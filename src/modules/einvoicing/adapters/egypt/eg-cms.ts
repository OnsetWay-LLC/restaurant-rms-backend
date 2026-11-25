import { createHash, createSign, createVerify, X509Certificate } from 'crypto';
import type { KeyObject } from 'crypto';

import {
  der,
  derChildren,
  derContext,
  derInteger,
  derOctetString,
  derOid,
  derSequence,
  derSet,
  derUtcTime,
  readDer,
  TAG,
} from '../saudi/sa-der';
import type { DerNode } from '../saudi/sa-der';

/*
 * Egypt (ETA) - CAdES-BES signature (CMS SignedData) written with node:crypto
 * and the small DER writer of the Saudi adapter; no library is available.
 *
 * Profile [OFF: ITIDA "Digital Signature Format V1.1"]:
 *   - detached (no eContent), SignedData version 3, ONE SignerInfo (version 1),
 *   - SHA-256 digest, sha256WithRSAEncryption signature,
 *   - signed attributes: ContentType (digestedData), MessageDigest (SHA-256 of
 *     the data), ESSSigningCertificateV2 (certHash mandatory, issuerSerial
 *     optional and left out), SigningTime (UTCTime, 1950-2049),
 *   - certificates = the signer certificate only, sid = IssuerAndSerialNumber,
 *   - no unsigned attributes.
 * The data is the canonical text of the document (eg-serialize.ts).
 * Chilkat's sample (DigestData = true, OmitAlgorithmIdNull) is the reference
 * for the content type and for the digest AlgorithmIdentifier without NULL.
 */

const OID_SIGNED_DATA = '1.2.840.113549.1.7.2';
const OID_DIGESTED_DATA = '1.2.840.113549.1.7.5';
const OID_CONTENT_TYPE = '1.2.840.113549.1.9.3';
const OID_MESSAGE_DIGEST = '1.2.840.113549.1.9.4';
const OID_SIGNING_TIME = '1.2.840.113549.1.9.5';
const OID_SIGNING_CERT_V2 = '1.2.840.113549.1.9.16.2.47';
const OID_SHA256 = '2.16.840.1.101.3.4.2.1';
const OID_SHA256_RSA = '1.2.840.113549.1.1.11';

const DER_NULL = Buffer.from([0x05, 0x00]);

/* the content octets of an OID (all OIDs used here are shorter than 128 octets) */
function oidHex(oid: string): string {
  return derOid(oid).subarray(2).toString('hex');
}

function sha256Alg(): Buffer {
  return derSequence(derOid(OID_SHA256));
}

function attribute(oid: string, value: Buffer): Buffer {
  return derSequence(derOid(oid), derSet(value));
}

/* DER SET OF: members ordered by their encoding */
function sortedAttributes(attributes: Buffer[]): Buffer[] {
  return [...attributes].sort((a, b) => Buffer.compare(a, b));
}

export interface CertificateIds {
  /* the complete certificate, DER */
  der: Buffer;
  /* IssuerAndSerialNumber, DER */
  issuer_and_serial: Buffer;
  public_key: KeyObject;
  subject: string;
  issuer: string;
  valid_from: Date;
  valid_to: Date;
}

/* DER certificate of a PEM (or a bare base64 body) */
export function readCertificate(pemOrBody: string): CertificateIds {
  const body = pemOrBody
    .replace(/-----(BEGIN|END) CERTIFICATE-----/g, '')
    .replace(/\s+/g, '');
  const lines = body.match(/.{1,64}/g) ?? [];
  const pem = `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
  const x509 = new X509Certificate(pem);
  const raw = x509.raw;
  const tbs = derChildren(derChildren(readDer(raw).node)[0]);
  /* [0] version is optional: serial is the first INTEGER */
  const first = tbs[0].tag === 0xa0 ? 1 : 0;
  const serial = tbs[first];
  const issuer = tbs[first + 2];

  if (serial.tag !== TAG.INTEGER || issuer.tag !== TAG.SEQUENCE) {
    throw new Error('The certificate layout is not recognised.');
  }

  return {
    der: raw,
    issuer_and_serial: derSequence(issuer.raw, serial.raw),
    public_key: x509.publicKey,
    subject: x509.subject.split('\n').reverse().join(', '),
    issuer: x509.issuer.split('\n').reverse().join(', '),
    valid_from: new Date(x509.validFrom),
    valid_to: new Date(x509.validTo),
  };
}

export interface CadesInput {
  /* the canonical text (UTF-8) */
  data: string;
  certificate: CertificateIds;
  /* signs the DER of the signed attributes with the private key (RSA PKCS#1 v1.5 + SHA-256) */
  sign: (toBeSigned: Buffer) => Buffer;
  signing_time?: Date;
}

export function buildCadesBes(input: CadesInput): Buffer {
  const digest = createHash('sha256').update(input.data, 'utf8').digest();
  const certHash = createHash('sha256').update(input.certificate.der).digest();
  const attributes = sortedAttributes([
    attribute(OID_CONTENT_TYPE, derOid(OID_DIGESTED_DATA)),
    attribute(OID_SIGNING_TIME, derUtcTime(input.signing_time ?? new Date())),
    attribute(OID_MESSAGE_DIGEST, derOctetString(digest)),
    /* SigningCertificateV2 { certs { ESSCertIDv2 { certHash } } } - hashAlgorithm defaults to SHA-256 */
    attribute(
      OID_SIGNING_CERT_V2,
      derSequence(derSequence(derSequence(derOctetString(certHash)))),
    ),
  ]);
  const toBeSigned = derSet(...attributes);
  const signature = input.sign(toBeSigned);
  const signerInfo = derSequence(
    derInteger(1n),
    input.certificate.issuer_and_serial,
    sha256Alg(),
    derContext(0, ...attributes),
    derSequence(derOid(OID_SHA256_RSA), DER_NULL),
    derOctetString(signature),
  );
  const signedData = derSequence(
    derInteger(3n),
    derSet(sha256Alg()),
    derSequence(derOid(OID_DIGESTED_DATA)),
    derContext(0, input.certificate.der),
    derSet(signerInfo),
  );

  return derSequence(derOid(OID_SIGNED_DATA), derContext(0, signedData));
}

/* RSA PKCS#1 v1.5 / SHA-256 with a PEM private key */
export function rsaSha256Signer(
  privateKey: KeyObject,
): (toBeSigned: Buffer) => Buffer {
  return (toBeSigned: Buffer): Buffer =>
    createSign('sha256').update(toBeSigned).sign(privateKey);
}

/* ------------------------------ inspection ------------------------------ */

export interface CadesProblem {
  code: string;
  message: string;
}

function child(node: DerNode, index: number): DerNode {
  const children = derChildren(node);

  if (index >= children.length)
    throw new Error(`DER: no child ${String(index)}`);

  return children[index];
}

/*
 * Checks the structure and both signatures of a CAdES-BES produced by
 * buildCadesBes: message digest = SHA-256(data), the signature over the signed
 * attributes verifies with the embedded certificate, the profile limits hold.
 * Used by the mock ETA service and by the specs.
 */
export function verifyCadesBes(
  signatureBase64: string,
  data: string,
): CadesProblem[] {
  const problems: CadesProblem[] = [];
  const add = (code: string, message: string): void => {
    problems.push({ code, message });
  };

  try {
    const contentInfo = readDer(Buffer.from(signatureBase64, 'base64')).node;
    const explicit = child(contentInfo, 1);
    const signedData = child(explicit, 0);
    const parts = derChildren(signedData);

    if (parts.length !== 5) {
      add(
        'EG_CMS_LAYOUT',
        `SignedData has ${String(parts.length)} parts, expected 5 (detached, one certificate, one signer).`,
      );

      return problems;
    }

    if (parts[0].content.toString('hex') !== '03')
      add('EG_CMS_VERSION', 'SignedData version must be 3.');

    if (derChildren(parts[2]).length !== 1)
      add('EG_CMS_DETACHED', 'The content must be detached (no eContent).');

    const certificates = derChildren(parts[3]);

    if (certificates.length !== 1)
      add('EG_CMS_CERTS', 'Exactly the signer certificate must be included.');

    const signerInfos = derChildren(parts[4]);

    if (signerInfos.length !== 1) {
      add('EG_CMS_SIGNERS', 'Exactly one SignerInfo is required.');

      return problems;
    }

    const info = derChildren(signerInfos[0]);

    if (info.length !== 6) {
      add(
        'EG_CMS_SIGNERINFO',
        'The SignerInfo must have version, sid, digest algorithm, signed attributes, signature algorithm and signature (no unsigned attributes).',
      );

      return problems;
    }

    if (info[0].content.toString('hex') !== '01')
      add('EG_CMS_VERSION', 'SignerInfo version must be 1.');

    const attributes = derChildren(info[3]);
    const byOid = new Map<string, DerNode>();

    for (const attr of attributes) {
      const parts2 = derChildren(attr);

      byOid.set(parts2[0].content.toString('hex'), parts2[1]);
    }

    const expectedOids = [
      OID_CONTENT_TYPE,
      OID_SIGNING_TIME,
      OID_MESSAGE_DIGEST,
      OID_SIGNING_CERT_V2,
    ].map((oid) => oidHex(oid));

    for (const hex of expectedOids) {
      if (!byOid.has(hex))
        add('EG_CMS_ATTRIBUTE', 'A required signed attribute is missing.');
    }

    const digestNode = byOid.get(oidHex(OID_MESSAGE_DIGEST));
    const expectedDigest = createHash('sha256').update(data, 'utf8').digest();

    if (!digestNode || !child(digestNode, 0).content.equals(expectedDigest)) {
      add(
        'EG_CMS_DIGEST',
        'The message digest is not the SHA-256 of the canonical text.',
      );
    }

    const certNode = certificates[0];
    const key = new X509Certificate(certNode.raw).publicKey;
    /* the signature covers the attributes encoded as a SET (tag 0x31), not as [0] */
    const toBeSigned = der(TAG.SET, info[3].content);
    const verified = createVerify('sha256')
      .update(toBeSigned)
      .verify(key, info[5].content);

    if (!verified)
      add(
        'EG_CMS_SIGNATURE',
        'The RSA signature over the signed attributes does not verify.',
      );
  } catch (error) {
    add('EG_CMS_PARSE', error instanceof Error ? error.message : String(error));
  }

  return problems;
}
