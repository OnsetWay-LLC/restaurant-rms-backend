import { createPrivateKey, createPublicKey } from 'crypto';
import type { KeyObject } from 'crypto';

import { asRecord, asString } from '../../common/ein-types';
import type { HttpClient } from '../../common/http-client';

import { buildCadesBes, readCertificate, rsaSha256Signer } from './eg-cms';
import type { CertificateIds } from './eg-cms';
import type { EgConfig } from './eg-config';

/*
 * Egypt (ETA) - who produces the CAdES-BES signature.
 *
 * ETA wants every e-invoice signed with the taxpayer's eSeal certificate (issued
 * by an ETA accepted CA, normally delivered on a USB token / HSM whose private
 * key cannot be exported). A cloud backend cannot sign with such a key, so the
 * signature is behind this interface:
 *
 *   PemKeySigner        signs here with a PEM private key + certificate (node:crypto
 *                       only). For software certificates the owner can export, and
 *                       for tests. The key is stored encrypted like every credential.
 *   ExternalSignerHttp  POSTs the canonical text to a signing agent that the owner
 *                       runs next to the token (a small service on the restaurant
 *                       PC or a remote-signing / HSM-as-a-service of the CA). This is
 *                       how a production setup with a USB token works.
 *
 * Both receive the canonical text (serializeEta) and return the base64 of the
 * CAdES-BES whose message digest is the SHA-256 of that text in UTF-8.
 */

export interface SignerResult {
  signature_base64: string;
}

export interface SignerProvider {
  readonly kind: 'pem' | 'external' | 'mock';
  signCanonical(serialized: string): Promise<SignerResult>;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/* ------------------------------- PEM key ------------------------------- */

export class PemKeySigner implements SignerProvider {
  readonly kind: 'pem' | 'mock';
  readonly certificate: CertificateIds;
  private readonly key: KeyObject;

  constructor(
    privateKeyPem: string,
    certificatePem: string,
    passphrase?: string,
    kind: 'pem' | 'mock' = 'pem',
  ) {
    this.kind = kind;
    this.key = createPrivateKey(
      passphrase ? { key: privateKeyPem, passphrase } : { key: privateKeyPem },
    );

    if (this.key.asymmetricKeyType !== 'rsa') {
      throw new Error(
        'The eSeal key must be an RSA key (ETA requires sha256WithRSAEncryption).',
      );
    }

    this.certificate = readCertificate(certificatePem);

    const publicDer = this.certificate.public_key.export({
      type: 'spki',
      format: 'der',
    });
    const keyDer = createPublicKey(this.key).export({
      type: 'spki',
      format: 'der',
    });

    if (!publicDer.equals(keyDer)) {
      throw new Error('The private key does not belong to the certificate.');
    }
  }

  signCanonical(serialized: string): Promise<SignerResult> {
    try {
      const cms = buildCadesBes({
        data: serialized,
        certificate: this.certificate,
        sign: rsaSha256Signer(this.key),
      });

      return Promise.resolve({ signature_base64: cms.toString('base64') });
    } catch (error) {
      return Promise.reject(asError(error));
    }
  }
}

/* ---------------------------- external signer ---------------------------- */

/*
 * Contract of the signing agent (also documented in NOTES.md):
 *   POST <signer_url>
 *   Authorization: Bearer <signer_api_key>      (only when a key is configured)
 *   { "serialized": "<canonical text>", "format": "CAdES-BES", "hash": "SHA-256", "encoding": "utf-8" }
 *   -> 200 { "signature_base64": "<base64 CMS>" }     ("signature" or "value" are accepted too)
 * Any other answer is an error; the document waits and is retried.
 */
export class ExternalSignerHttp implements SignerProvider {
  readonly kind = 'external' as const;

  constructor(
    private readonly http: HttpClient,
    private readonly url: string,
    private readonly apiKey: string | null,
    private readonly timeoutMs: number,
  ) {}

  async signCanonical(serialized: string): Promise<SignerResult> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };

    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    const response = await this.http.request({
      method: 'POST',
      url: this.url,
      headers,
      body: JSON.stringify({
        serialized,
        format: 'CAdES-BES',
        hash: 'SHA-256',
        encoding: 'utf-8',
      }),
      timeout_ms: this.timeoutMs,
    });

    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `The signing service answered HTTP ${String(response.status)}.`,
      );
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(response.body);
    } catch {
      throw new Error('The signing service did not answer with JSON.');
    }

    const record = asRecord(parsed);
    const signature =
      asString(record?.signature_base64) ??
      asString(record?.signature) ??
      asString(record?.value);

    if (!signature) {
      throw new Error('The signing service answer has no signature_base64.');
    }

    return { signature_base64: signature };
  }
}

/* ------------------------------- the choice ------------------------------- */

export class SignerUnavailableError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/*
 * The signer chosen by config.signer_mode. Returns null for signer_mode = none
 * (receipts only). `mockSigner` replaces the choice in test mode.
 */
export function createSigner(
  cfg: EgConfig,
  credentials: Record<string, string>,
  http: HttpClient,
  mockSigner: SignerProvider | null,
): SignerProvider | null {
  if (mockSigner) return mockSigner;

  if (cfg.signer_mode === 'none') return null;

  if (cfg.signer_mode === 'external') {
    if (!cfg.signer_url) {
      throw new SignerUnavailableError(
        'EG_SIGNER_MISSING',
        'signer_url is not configured.',
      );
    }

    return new ExternalSignerHttp(
      http,
      cfg.signer_url,
      credentials.signer_api_key ?? null,
      cfg.signer_timeout_ms,
    );
  }

  const key = credentials.signer_private_key_pem;
  const certificate = credentials.signer_certificate_pem;

  if (!key || !certificate) {
    throw new SignerUnavailableError(
      'EG_SIGNER_MISSING',
      'The eSeal private key and certificate (PEM) are not stored.',
    );
  }

  try {
    return new PemKeySigner(
      key,
      certificate,
      credentials.signer_key_passphrase,
    );
  } catch (error) {
    throw new SignerUnavailableError(
      'EG_SIGNER_INVALID',
      asError(error).message,
    );
  }
}
