import { generateKeyPairSync, randomBytes, sign } from 'crypto';
import type { KeyObject } from 'crypto';

import { asRecord, asString } from '../../common/ein-types';
import type {
  HttpClient,
  HttpRequest,
  HttpResponse,
} from '../../common/http-client';

import { invoiceHash, parseXml, textContent } from './sa-c14n';
import type { XElement } from './sa-c14n';
import type { SaMockResult } from './sa-config';
import {
  derBitString,
  derChildren,
  derContext,
  derIa5,
  derInteger,
  derOid,
  derSequence,
  derSet,
  derUtcTime,
  derUtf8,
  readDer,
} from './sa-der';
import { decodeQr } from './sa-qr';
import {
  certificateBody,
  DS_NS,
  loadCertificate,
  verifyInvoiceHash,
} from './sa-sign';

/*
 * TEST MODE (config.mock = true): this client plays the ZATCA gateway.
 * Nothing is sent. It is more than a canned answer: it re-computes the invoice
 * hash with the canonicalizer, checks the XAdES signature with the certificate
 * inside the document and decodes the QR, so a mock run proves the document is
 * self-consistent. The certificates it issues are signed by a throw-away CA key
 * that exists only in memory ("MOCK-ZATCA-CA").
 */

const ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const DOMAIN_COMPONENT = '0.9.2342.19200300.100.1.25';
const COMMON_NAME = '2.5.4.3';

interface MockCa {
  key: KeyObject;
  issuer: Buffer;
}

let cachedCa: MockCa | null = null;

function mockCa(): MockCa {
  if (cachedCa) return cachedCa;

  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const dc = (value: string): Buffer =>
    derSet(derSequence(derOid(DOMAIN_COMPONENT), derIa5(value)));

  cachedCa = {
    key: pair.privateKey,
    issuer: derSequence(
      dc('local'),
      dc('gov'),
      dc('extgazt'),
      derSet(derSequence(derOid(COMMON_NAME), derUtf8('MOCK-ZATCA-CA'))),
    ),
  };

  return cachedCa;
}

/* an X.509 certificate for the given subject / public key, signed by the mock CA; returns the body (base64 DER) */
export function mockCertificateBody(
  subjectDer: Buffer,
  spkiDer: Buffer,
): string {
  const ca = mockCa();
  const now = Date.now();
  const algorithm = derSequence(derOid(ECDSA_SHA256));
  const serial = BigInt(`0x${randomBytes(12).toString('hex')}`) + 1n;
  const tbs = derSequence(
    derContext(0, derInteger(2n)),
    derInteger(serial),
    algorithm,
    ca.issuer,
    derSequence(
      derUtcTime(new Date(now - 24 * 3600 * 1000)),
      derUtcTime(new Date(now + 5 * 365 * 24 * 3600 * 1000)),
    ),
    subjectDer,
    spkiDer,
  );
  const signature = sign('sha256', tbs, { key: ca.key, dsaEncoding: 'der' });

  return derSequence(tbs, algorithm, derBitString(signature)).toString(
    'base64',
  );
}

/* subject name and public key info of a PKCS#10 request */
function csrParts(csrDer: Buffer): { subject: Buffer; spki: Buffer } {
  const request = readDer(csrDer).node;
  const info = derChildren(derChildren(request)[0]);

  return { subject: info[1].raw, spki: info[2].raw };
}

/* subject name and public key info of a certificate (version 3 layout) */
function certificateParts(certificateDer: Buffer): {
  subject: Buffer;
  spki: Buffer;
} {
  const tbs = derChildren(derChildren(readDer(certificateDer).node)[0]);

  return { subject: tbs[5].raw, spki: tbs[6].raw };
}

/* a self-contained certificate for the unit tests (key pair + certificate) */
export function mockIdentity(): {
  private_key_pem: string;
  certificate_token: string;
} {
  const pair = generateKeyPairSync('ec', {
    namedCurve: 'secp256k1',
    privateKeyEncoding: { type: 'sec1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'der' },
  });
  const subject = derSequence(
    derSet(derSequence(derOid(COMMON_NAME), derUtf8('MOCK-EGS-UNIT'))),
  );
  const body = mockCertificateBody(subject, pair.publicKey);

  return {
    private_key_pem: pair.privateKey,
    certificate_token: Buffer.from(body, 'utf8').toString('base64'),
  };
}

/* ------------------------------ verification ------------------------------ */

function descendants(root: XElement, uri: string, local: string): XElement[] {
  const found: XElement[] = [];

  for (const child of root.children) {
    if (child.kind !== 'element') continue;

    if (child.uri === uri && child.local === local) found.push(child);

    found.push(...descendants(child, uri, local));
  }

  return found;
}

export interface MockProblem {
  code: string;
  message: string;
}

/* the checks ZATCA's validator makes first: hash, signature, QR */
export function verifySignedInvoice(
  xml: string,
  claimedHash: string,
): MockProblem[] {
  const problems: MockProblem[] = [];
  const computed = invoiceHash(xml);

  if (computed !== claimedHash) {
    problems.push({
      code: 'invalid-hash',
      message: `The invoiceHash of the request does not match the canonical hash of the XML (${computed}).`,
    });
  }

  const root = parseXml(xml);
  const value = descendants(root, DS_NS, 'SignatureValue')[0];
  const certificate = descendants(root, DS_NS, 'X509Certificate')[0];
  const digest = descendants(root, DS_NS, 'DigestValue')[0];

  if (!value || !certificate || !digest) {
    problems.push({
      code: 'missing-signature',
      message: 'The XAdES signature block is incomplete.',
    });

    return problems;
  }

  if (textContent(digest) !== computed) {
    problems.push({
      code: 'invalid-reference-digest',
      message:
        'The DigestValue of the invoice reference is not the invoice hash.',
    });
  }

  try {
    const cert = loadCertificate(textContent(certificate));

    if (!verifyInvoiceHash(computed, textContent(value), cert.public_key)) {
      problems.push({
        code: 'invalid-digital-signature',
        message: 'The signature does not verify with the embedded certificate.',
      });
    }
  } catch (error) {
    problems.push({
      code: 'invalid-certificate',
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const embedded = descendants(
    root,
    'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
    'EmbeddedDocumentBinaryObject',
  );
  const qrObject = embedded[embedded.length - 1] as XElement | undefined;

  try {
    const entries = qrObject ? decodeQr(textContent(qrObject)) : [];
    const tag6 = entries.find((e) => e.tag === 6);

    if (!tag6 || tag6.value.toString('base64') !== computed) {
      problems.push({
        code: 'invalid-qr',
        message: 'QR tag 6 is not the invoice hash.',
      });
    }
  } catch (error) {
    problems.push({
      code: 'invalid-qr',
      message: error instanceof Error ? error.message : String(error),
    });
  }

  return problems;
}

/* ------------------------------ the gateway ------------------------------ */

function info(): Record<string, string> {
  return {
    type: 'INFO',
    code: 'XSD_ZATCA_VALID',
    category: 'XSD validation',
    message:
      'Complied with UBL 2.1 standards in line with ZATCA specifications (mock)',
    status: 'PASS',
  };
}

function reply(status: number, body: Record<string, unknown>): HttpResponse {
  return { status, body: JSON.stringify(body) };
}

function pathOf(url: string): string {
  const withoutQuery = url.split('?')[0];

  return withoutQuery.replace(/\/+$/, '');
}

function parseBody(body: string | undefined): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(body ?? '') as unknown);
  } catch {
    return null;
  }
}

export class MockZatcaClient implements HttpClient {
  constructor(private readonly result: SaMockResult) {}

  request(req: HttpRequest): Promise<HttpResponse> {
    return Promise.resolve(this.handle(req));
  }

  private handle(req: HttpRequest): HttpResponse {
    const path = pathOf(req.url);
    const body = parseBody(req.body);

    if (path.endsWith('/compliance/invoices'))
      return this.invoice(body, 'compliance');
    if (path.endsWith('/production/csids')) return this.productionCsid(req);
    if (path.endsWith('/compliance')) return this.complianceCsid(body);
    if (path.endsWith('/invoices/reporting/single'))
      return this.invoice(body, 'reporting');
    if (path.endsWith('/invoices/clearance/single'))
      return this.invoice(body, 'clearance');

    return reply(404, {
      code: 'MOCK_NOT_FOUND',
      message: `The mock gateway has no ${path}.`,
    });
  }

  private complianceCsid(body: Record<string, unknown> | null): HttpResponse {
    const csr = asString(body?.csr);

    if (!csr || this.result === 'rejected') {
      return reply(400, {
        errors: [
          {
            code: 'Invalid-CSR',
            category: 'CSR',
            message:
              'The provided Certificate Signing Request (CSR) is invalid (mock).',
          },
        ],
      });
    }

    try {
      const pem = Buffer.from(csr, 'base64').toString('utf8');
      const der = Buffer.from(
        pem
          .replace(/-----(BEGIN|END) CERTIFICATE REQUEST-----/g, '')
          .replace(/\s+/g, ''),
        'base64',
      );
      const parts = csrParts(der);

      return reply(200, {
        requestID: '1234567890123',
        dispositionMessage: 'ISSUED',
        binarySecurityToken: Buffer.from(
          mockCertificateBody(parts.subject, parts.spki),
          'utf8',
        ).toString('base64'),
        secret: randomBytes(32).toString('base64'),
      });
    } catch (error) {
      return reply(400, {
        errors: [
          {
            code: 'Invalid-CSR',
            category: 'CSR',
            message: error instanceof Error ? error.message : String(error),
          },
        ],
      });
    }
  }

  private productionCsid(req: HttpRequest): HttpResponse {
    const auth = req.headers.Authorization ?? '';
    const token = Buffer.from(auth.replace(/^Basic\s+/i, ''), 'base64')
      .toString('utf8')
      .split(':')[0];

    if (!token || this.result === 'rejected') {
      return reply(400, {
        errors: [
          {
            code: 'Invalid-Request',
            category: 'CSID',
            message: 'The production CSID was refused (mock).',
          },
        ],
      });
    }

    try {
      const der = Buffer.from(certificateBody(token), 'base64');
      const parts = certificateParts(der);

      return reply(200, {
        requestID: '1234567890124',
        dispositionMessage: 'ISSUED',
        binarySecurityToken: Buffer.from(
          mockCertificateBody(parts.subject, parts.spki),
          'utf8',
        ).toString('base64'),
        secret: randomBytes(32).toString('base64'),
      });
    } catch (error) {
      return reply(400, {
        errors: [
          {
            code: 'Invalid-Request',
            category: 'CSID',
            message: error instanceof Error ? error.message : String(error),
          },
        ],
      });
    }
  }

  private invoice(
    body: Record<string, unknown> | null,
    endpoint: 'compliance' | 'reporting' | 'clearance',
  ): HttpResponse {
    const encoded = asString(body?.invoice);
    const claimed = asString(body?.invoiceHash);

    if (!encoded || !claimed) {
      return reply(400, {
        errors: [
          {
            code: 'Invalid-Request',
            category: 'request',
            message: 'invoice and invoiceHash are required.',
          },
        ],
      });
    }

    const xml = Buffer.from(encoded, 'base64').toString('utf8');
    let problems: MockProblem[];

    try {
      problems = verifySignedInvoice(xml, claimed);
    } catch (error) {
      problems = [
        {
          code: 'invalid-xml',
          message: error instanceof Error ? error.message : String(error),
        },
      ];
    }

    const standard = /<cbc:InvoiceTypeCode name="01/.test(xml);
    const statusKey =
      standard && endpoint !== 'reporting'
        ? 'clearanceStatus'
        : 'reportingStatus';
    const rejected = problems.length > 0 || this.result === 'rejected';

    if (rejected) {
      const errorMessages =
        problems.length > 0
          ? problems.map((p) => ({
              type: 'ERROR',
              code: p.code,
              category: 'MOCK',
              message: p.message,
              status: 'ERROR',
            }))
          : [
              {
                type: 'ERROR',
                code: 'MOCK_REJECTED',
                category: 'MOCK',
                message: 'Canned rejection (config.mock_result = rejected).',
                status: 'ERROR',
              },
            ];

      return reply(400, {
        validationResults: {
          infoMessages: [],
          warningMessages: [],
          errorMessages,
          status: 'ERROR',
        },
        [statusKey]:
          standard && endpoint !== 'reporting' ? 'NOT_CLEARED' : 'NOT_REPORTED',
        ...(statusKey === 'clearanceStatus' ? { clearedInvoice: null } : {}),
      });
    }

    const warning = this.result === 'warning';
    const done = statusKey === 'clearanceStatus' ? 'CLEARED' : 'REPORTED';

    return reply(warning ? 202 : 200, {
      validationResults: {
        infoMessages: [info()],
        warningMessages: warning
          ? [
              {
                type: 'WARNING',
                code: 'BR-KSA-F-06',
                category: 'KSA',
                message: 'Canned warning (config.mock_result = warning).',
                status: 'WARNING',
              },
            ]
          : [],
        errorMessages: [],
        status: warning ? 'WARNING' : 'PASS',
      },
      [statusKey]: done,
      ...(statusKey === 'clearanceStatus' ? { clearedInvoice: encoded } : {}),
    });
  }
}
