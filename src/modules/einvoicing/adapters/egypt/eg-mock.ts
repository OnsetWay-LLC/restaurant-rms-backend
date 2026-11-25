import { createHash, generateKeyPairSync, randomBytes, sign } from 'crypto';

import { asString } from '../../common/ein-types';
import type {
  HttpClient,
  HttpRequest,
  HttpResponse,
} from '../../common/http-client';
import {
  derBitString,
  derContext,
  derInteger,
  derOid,
  derSequence,
  derSet,
  derUtcTime,
  derUtf8,
} from '../saudi/sa-der';

import { verifyCadesBes } from './eg-cms';
import { parseEgObject, receiptUuid, serializeEta } from './eg-serialize';
import type { EgObject } from './eg-serialize';
import { PemKeySigner } from './eg-signer';

/*
 * TEST MODE (config.mock = true): this client plays the ETA identity service
 * and the invoicing / e-receipt APIs. Nothing is sent. Like the Saudi mock it is
 * more than a canned answer:
 *   - an e-invoice is rejected unless its CAdES-BES signature verifies against the
 *     canonical text of the document (so the serializer, the CMS writer and the
 *     signer are all exercised),
 *   - a receipt is rejected unless header.uuid is the SHA-256 of its canonical text,
 *   - config.mock_reject = true answers every submission with a canned rejection.
 * The eSeal used in test mode is a throw-away RSA key + self-signed certificate
 * generated in memory ("MOCK-ETA-ESEAL").
 */

const OID_SHA256_RSA = '1.2.840.113549.1.1.11';
const OID_COMMON_NAME = '2.5.4.3';
const DER_NULL = Buffer.from([0x05, 0x00]);

export interface MockIdentity {
  private_key_pem: string;
  certificate_pem: string;
}

let cachedIdentity: MockIdentity | null = null;

/* a self-signed RSA certificate + key, only for test mode and the specs */
export function mockEgIdentity(): MockIdentity {
  if (cachedIdentity) return cachedIdentity;

  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const name = derSequence(
    derSet(derSequence(derOid(OID_COMMON_NAME), derUtf8('MOCK-ETA-ESEAL'))),
  );
  const algorithm = derSequence(derOid(OID_SHA256_RSA), DER_NULL);
  const now = Date.now();
  const tbs = derSequence(
    derContext(0, derInteger(2n)),
    derInteger(BigInt(`0x${randomBytes(10).toString('hex')}`) + 1n),
    algorithm,
    name,
    derSequence(
      derUtcTime(new Date(now - 24 * 3600 * 1000)),
      derUtcTime(new Date(now + 5 * 365 * 24 * 3600 * 1000)),
    ),
    name,
    pair.publicKey.export({ type: 'spki', format: 'der' }),
  );
  const signature = sign('sha256', tbs, pair.privateKey);
  const certificate = derSequence(
    tbs,
    algorithm,
    derBitString(signature),
  ).toString('base64');
  const lines = certificate.match(/.{1,64}/g) ?? [];

  cachedIdentity = {
    private_key_pem: pair.privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString(),
    certificate_pem: `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`,
  };

  return cachedIdentity;
}

export function mockSigner(): PemKeySigner {
  const identity = mockEgIdentity();

  return new PemKeySigner(
    identity.private_key_pem,
    identity.certificate_pem,
    undefined,
    'mock',
  );
}

/* ------------------------------ the services ------------------------------ */

/* submission uuid -> the receipts it carried (the mock has no database) */
const SUBMISSIONS = new Map<string, string[]>();
const MAX_SUBMISSIONS = 500;

function reply(status: number, body: unknown): HttpResponse {
  return { status, body: JSON.stringify(body) };
}

function pathOf(url: string): string {
  return url.split('?')[0].replace(/\/+$/, '');
}

function alnum(seed: string, length: number): string {
  const hex = createHash('sha256')
    .update(seed, 'utf8')
    .digest('hex')
    .toUpperCase();

  return hex.repeat(2).slice(0, length);
}

function errorBody(
  code: string,
  message: string,
  target?: string,
): Record<string, unknown> {
  return { error: { code, message, target: target ?? null, details: [] } };
}

function signatureOf(root: EgObject | null): string | null {
  const list = root?.signatures;

  if (!Array.isArray(list) || list.length === 0) return null;

  const first = list[0];

  if (first === null || typeof first !== 'object' || Array.isArray(first))
    return null;

  const value = first.value;

  return typeof value === 'string' && value.length > 0 ? value : null;
}

export class MockEtaClient implements HttpClient {
  constructor(private readonly reject: boolean) {}

  request(req: HttpRequest): Promise<HttpResponse> {
    return Promise.resolve(this.handle(req));
  }

  private handle(req: HttpRequest): HttpResponse {
    const path = pathOf(req.url);

    if (req.method === 'POST' && path.endsWith('/connect/token'))
      return this.token(req);

    if (!(req.headers.Authorization ?? '').startsWith('Bearer ')) {
      return reply(401, errorBody('Unauthorized', 'No bearer token (mock).'));
    }

    if (
      req.method === 'POST' &&
      path.endsWith('/api/v1.0/documentsubmissions')
    ) {
      return this.submitInvoice(req.body);
    }

    if (req.method === 'POST' && path.endsWith('/api/v1/receiptsubmissions')) {
      return this.submitReceipt(req.body);
    }

    const detail = /\/api\/v1\.0\/documents\/([^/]+)\/details$/.exec(path);

    if (req.method === 'GET' && detail) {
      return reply(200, {
        uuid: detail[1],
        status: 'Valid',
        longId: alnum(detail[1], 42),
        validationResults: { status: 'Valid', validationSteps: [] },
      });
    }

    const batch = /\/api\/v1\/receiptsubmissions\/([^/]+)\/details$/.exec(path);

    if (req.method === 'GET' && batch) {
      const uuids = SUBMISSIONS.get(batch[1]) ?? [];

      return reply(200, {
        submissionuuid: batch[1],
        status: uuids.length > 0 ? 'Valid' : 'InProgress',
        receipts: uuids.map((uuid) => ({
          uuid,
          status: 'Valid',
          longId: alnum(uuid, 60),
        })),
      });
    }

    if (
      req.method === 'PUT' &&
      /\/api\/v1\.0\/documents\/state\/[^/]+\/state$/.test(path)
    ) {
      return reply(200, {});
    }

    return reply(
      404,
      errorBody('NotFound', `The mock ETA has no ${req.method} ${path}.`),
    );
  }

  private token(req: HttpRequest): HttpResponse {
    const form = new URLSearchParams(req.body ?? '');
    const basic = (req.headers.Authorization ?? '').startsWith('Basic ');
    const pos = Boolean(req.headers.posserial);

    if (form.get('grant_type') !== 'client_credentials') {
      return reply(400, { error: 'unsupported_grant_type' });
    }

    if (!basic && !form.get('client_id'))
      return reply(400, { error: 'invalid_client' });
    if (pos && !req.headers.presharedkey)
      return reply(400, { error: 'invalid_presharedkey' });

    return reply(200, {
      access_token: `mock-${randomBytes(8).toString('hex')}`,
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'InvoicingAPI',
    });
  }

  private rejectedCanned(
    own: string,
    key: 'internalId' | 'receiptNumber',
  ): HttpResponse {
    return reply(202, {
      submissionUUID: alnum(own, 26),
      acceptedDocuments: [],
      rejectedDocuments: [
        {
          [key]: own,
          error: {
            code: 'MOCK_REJECTED',
            message: 'Canned rejection (config.mock_reject = true).',
            target: own,
            details: [],
          },
        },
      ],
    });
  }

  private submitInvoice(body: string | undefined): HttpResponse {
    const root = parseEgObject(body ?? '');
    const documents = root?.documents;

    if (!root || !Array.isArray(documents) || documents.length === 0) {
      return reply(
        400,
        errorBody(
          'BadStructure',
          'The body must be { documents: [...] } (mock).',
        ),
      );
    }

    const doc = documents[0];

    if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
      return reply(
        400,
        errorBody('BadStructure', 'A document must be an object (mock).'),
      );
    }

    const internalId =
      typeof doc.internalID === 'string' ? doc.internalID : 'unknown';

    if (this.reject) return this.rejectedCanned(internalId, 'internalId');

    const signature = signatureOf(doc);
    const problems = signature
      ? verifyCadesBes(signature, serializeEta(doc))
      : [
          {
            code: 'EG_NO_SIGNATURE',
            message: 'The document has no issuer signature.',
          },
        ];

    if (problems.length > 0) {
      return reply(202, {
        submissionUUID: alnum(internalId, 26),
        acceptedDocuments: [],
        rejectedDocuments: [
          {
            internalId,
            error: {
              code: 'MOCK_INVALID_SIGNATURE',
              message: 'The signature does not match the document.',
              target: internalId,
              details: problems.map((p) => ({
                code: p.code,
                message: p.message,
                target: 'signatures',
              })),
            },
          },
        ],
      });
    }

    const uuid = alnum(`uuid:${internalId}`, 26);

    return reply(202, {
      submissionUUID: alnum(`sub:${internalId}`, 26),
      acceptedDocuments: [{ uuid, longId: alnum(uuid, 42), internalId }],
      rejectedDocuments: [],
    });
  }

  private submitReceipt(body: string | undefined): HttpResponse {
    const root = parseEgObject(body ?? '');
    const receipts = root?.receipts;

    if (!root || !Array.isArray(receipts) || receipts.length === 0) {
      return reply(
        400,
        errorBody(
          'BadStructure',
          'The body must be { receipts: [...] } (mock).',
        ),
      );
    }

    const receipt = receipts[0];

    if (
      receipt === null ||
      typeof receipt !== 'object' ||
      Array.isArray(receipt)
    ) {
      return reply(
        400,
        errorBody('BadStructure', 'A receipt must be an object (mock).'),
      );
    }

    const header = receipt.header;
    const headerRecord =
      header !== null && typeof header === 'object' && !Array.isArray(header)
        ? header
        : null;
    const number = asString(headerRecord?.receiptNumber) ?? 'unknown';
    const uuid = asString(headerRecord?.uuid) ?? '';

    if (this.reject) return this.rejectedCanned(number, 'receiptNumber');

    const problems: { code: string; message: string }[] = [];

    if (uuid !== receiptUuid(receipt)) {
      problems.push({
        code: 'EG_UUID',
        message: 'header.uuid is not the SHA-256 of the serialized receipt.',
      });
    }

    const signature = signatureOf(root);

    if (signature) {
      for (const p of verifyCadesBes(signature, serializeEta({ receipts })))
        problems.push(p);
    }

    if (problems.length > 0) {
      return reply(202, {
        submissionUUID: alnum(number, 30),
        acceptedDocuments: [],
        rejectedDocuments: [
          {
            receiptNumber: number,
            uuid,
            error: {
              message: 'The receipt is not valid (mock).',
              target: uuid,
              details: problems.map((p) => ({
                code: p.code,
                message: p.message,
              })),
            },
          },
        ],
      });
    }

    const submission = alnum(`sub:${uuid}`, 30);

    if (SUBMISSIONS.size >= MAX_SUBMISSIONS) SUBMISSIONS.clear();

    SUBMISSIONS.set(submission, [uuid]);

    return reply(202, {
      submissionUUID: submission,
      acceptedDocuments: [
        { uuid, longId: alnum(uuid, 60), receiptNumber: number },
      ],
      rejectedDocuments: [],
    });
  }
}
