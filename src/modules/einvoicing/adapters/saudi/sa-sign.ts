import {
  createHash,
  createPrivateKey,
  sign,
  verify,
  X509Certificate,
} from 'crypto';
import type { KeyObject } from 'crypto';

import { certificateSignature } from './sa-der';

/*
 * XAdES-B-B enveloped signature of a ZATCA invoice (Security Features
 * Implementation Standards): ECDSA / SHA-256 with the private key of the
 * device, the CSID certificate in KeyInfo, a SignedProperties block with
 * SigningTime and SigningCertificate (digest + issuer + serial).
 *
 * Conventions reproduced from ZATCA's own SDK samples and the open source
 * reference implementations (they are NOT spelled out in the PDFs, see
 * NOTES.md "verified vs not verified"):
 *   - SignatureValue = ECDSA-SHA256 over the 32 raw bytes of the invoice hash
 *     (the same signature goes into QR tag 7);
 *   - DigestValue of the SignedProperties and of the certificate are
 *     base64( hex( SHA-256 ) ), the invoice DigestValue is base64( raw SHA-256 );
 *   - the SignedProperties digest is taken over its canonical text with only
 *     xmlns:xades / xmlns:ds declared where they are used;
 *   - X509IssuerName is the issuer in reverse (RFC 2253) order, separated by
 *     ", ", X509SerialNumber is decimal.
 * Pure functions, node:crypto only.
 */

export const DS_NS = 'http://www.w3.org/2000/09/xmldsig#';
export const XADES_NS = 'http://uri.etsi.org/01903/v1.3.2#';
const SHA256_URI = 'http://www.w3.org/2001/04/xmlenc#sha256';
const C14N11_URI = 'http://www.w3.org/2006/12/xml-c14n11';
const ECDSA_SHA256_URI = 'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256';
const XPATH_URI = 'http://www.w3.org/TR/1999/REC-xpath-19991116';

export interface SaCertificate {
  /* the base64 DER body, one line (what ds:X509Certificate holds) */
  body: string;
  pem: string;
  issuer_name: string;
  serial_decimal: string;
  subject: string;
  valid_from: Date;
  valid_to: Date;
  public_key_der: Buffer;
  signature_der: Buffer;
  public_key: KeyObject;
}

/*
 * The CSID of the API is base64( certificate body ) (a double encoding).
 * Accepts that token, the bare certificate body or a PEM.
 */
export function certificateBody(token: string): string {
  const stripped = token
    .replace(/-----(BEGIN|END) CERTIFICATE-----/g, '')
    .replace(/\s+/g, '');

  if (stripped.startsWith('MII')) return stripped;

  const decoded = Buffer.from(stripped, 'base64')
    .toString('utf8')
    .replace(/\s+/g, '');

  if (decoded.startsWith('MII')) return decoded;

  throw new Error(
    'The certificate is not a valid ZATCA CSID (expected base64 DER).',
  );
}

export function pemOf(body: string): string {
  const lines = body.match(/.{1,64}/g) ?? [];

  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/* node prints the issuer in DER order, one attribute per line: ZATCA wants the reverse, joined by ", " */
export function issuerRfc2253(issuer: string): string {
  return issuer
    .split('\n')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .reverse()
    .join(', ');
}

export function loadCertificate(token: string): SaCertificate {
  const body = certificateBody(token);
  const pem = pemOf(body);
  const x509 = new X509Certificate(pem);

  return {
    body,
    pem,
    issuer_name: issuerRfc2253(x509.issuer),
    serial_decimal: BigInt(`0x${x509.serialNumber}`).toString(10),
    subject: x509.subject.split('\n').reverse().join(', '),
    valid_from: new Date(x509.validFrom),
    valid_to: new Date(x509.validTo),
    public_key_der: x509.publicKey.export({ type: 'spki', format: 'der' }),
    signature_der: certificateSignature(x509.raw),
    public_key: x509.publicKey,
  };
}

/* base64 of the lower case hex digest (the ZATCA convention for the XAdES digests) */
export function sha256HexBase64(data: string): string {
  const hex = createHash('sha256').update(data, 'utf8').digest('hex');

  return Buffer.from(hex, 'utf8').toString('base64');
}

/* ECDSA / SHA-256 over the raw bytes of the base64 invoice hash, DER encoded, base64 */
export function signInvoiceHash(
  hashBase64: string,
  privateKeyPem: string,
): string {
  const key = createPrivateKey(privateKeyPem);

  return sign('sha256', Buffer.from(hashBase64, 'base64'), {
    key,
    dsaEncoding: 'der',
  }).toString('base64');
}

export function verifyInvoiceHash(
  hashBase64: string,
  signatureBase64: string,
  publicKey: KeyObject,
): boolean {
  return verify(
    'sha256',
    Buffer.from(hashBase64, 'base64'),
    { key: publicKey, dsaEncoding: 'der' },
    Buffer.from(signatureBase64, 'base64'),
  );
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/*
 * The SignedProperties block. `canonical` is the exact text that is digested
 * (apex declares xmlns:xades, every ds: element declares xmlns:ds); `embedded`
 * is the same text as written inside the document, where xmlns:xades is
 * inherited from xades:QualifyingProperties.
 */
export interface SignedProperties {
  canonical: string;
  embedded: string;
  digest: string;
}

export function signedProperties(
  signingTime: string,
  cert: SaCertificate,
): SignedProperties {
  const dsDecl = `xmlns:ds="${DS_NS}"`;
  const body =
    `<xades:SignedSignatureProperties>` +
    `<xades:SigningTime>${signingTime}</xades:SigningTime>` +
    `<xades:SigningCertificate><xades:Cert><xades:CertDigest>` +
    `<ds:DigestMethod ${dsDecl} Algorithm="${SHA256_URI}"></ds:DigestMethod>` +
    `<ds:DigestValue ${dsDecl}>${sha256HexBase64(cert.body)}</ds:DigestValue>` +
    `</xades:CertDigest><xades:IssuerSerial>` +
    `<ds:X509IssuerName ${dsDecl}>${escapeXmlText(cert.issuer_name)}</ds:X509IssuerName>` +
    `<ds:X509SerialNumber ${dsDecl}>${cert.serial_decimal}</ds:X509SerialNumber>` +
    `</xades:IssuerSerial></xades:Cert></xades:SigningCertificate>` +
    `</xades:SignedSignatureProperties>`;
  const canonical =
    `<xades:SignedProperties xmlns:xades="${XADES_NS}" Id="xadesSignedProperties">` +
    `${body}</xades:SignedProperties>`;
  const embedded = `<xades:SignedProperties Id="xadesSignedProperties">${body}</xades:SignedProperties>`;

  return { canonical, embedded, digest: sha256HexBase64(canonical) };
}

export interface SignatureBlock {
  /* the complete ext:UBLExtensions element */
  extensions_xml: string;
  signature_base64: string;
}

export function buildSignatureBlock(opts: {
  hash_base64: string;
  signing_time: string;
  certificate: SaCertificate;
  private_key_pem: string;
}): SignatureBlock {
  const props = signedProperties(opts.signing_time, opts.certificate);
  const signature = signInvoiceHash(opts.hash_base64, opts.private_key_pem);
  const xpath = (expression: string): string =>
    `<ds:Transform Algorithm="${XPATH_URI}"><ds:XPath>${expression}</ds:XPath></ds:Transform>`;
  const signedInfo =
    `<ds:SignedInfo>` +
    `<ds:CanonicalizationMethod Algorithm="${C14N11_URI}"></ds:CanonicalizationMethod>` +
    `<ds:SignatureMethod Algorithm="${ECDSA_SHA256_URI}"></ds:SignatureMethod>` +
    `<ds:Reference Id="invoiceSignedData" URI=""><ds:Transforms>` +
    xpath('not(//ancestor-or-self::ext:UBLExtensions)') +
    xpath('not(//ancestor-or-self::cac:Signature)') +
    xpath(
      "not(//ancestor-or-self::cac:AdditionalDocumentReference[cbc:ID='QR'])",
    ) +
    `<ds:Transform Algorithm="${C14N11_URI}"></ds:Transform>` +
    `</ds:Transforms><ds:DigestMethod Algorithm="${SHA256_URI}"></ds:DigestMethod>` +
    `<ds:DigestValue>${opts.hash_base64}</ds:DigestValue></ds:Reference>` +
    `<ds:Reference Type="http://www.w3.org/2000/09/xmldsig#SignatureProperties" URI="#xadesSignedProperties">` +
    `<ds:DigestMethod Algorithm="${SHA256_URI}"></ds:DigestMethod>` +
    `<ds:DigestValue>${props.digest}</ds:DigestValue></ds:Reference>` +
    `</ds:SignedInfo>`;
  const extensions =
    `<ext:UBLExtensions><ext:UBLExtension>` +
    `<ext:ExtensionURI>urn:oasis:names:specification:ubl:dsig:enveloped:xades</ext:ExtensionURI>` +
    `<ext:ExtensionContent>` +
    `<sig:UBLDocumentSignatures xmlns:sig="urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2" ` +
    `xmlns:sac="urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2" ` +
    `xmlns:sbc="urn:oasis:names:specification:ubl:schema:xsd:SignatureBasicComponents-2">` +
    `<sac:SignatureInformation>` +
    `<cbc:ID>urn:oasis:names:specification:ubl:signature:1</cbc:ID>` +
    `<sbc:ReferencedSignatureID>urn:oasis:names:specification:ubl:signature:Invoice</sbc:ReferencedSignatureID>` +
    `<ds:Signature xmlns:ds="${DS_NS}" Id="signature">` +
    signedInfo +
    `<ds:SignatureValue>${signature}</ds:SignatureValue>` +
    `<ds:KeyInfo><ds:X509Data><ds:X509Certificate>${opts.certificate.body}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>` +
    `<ds:Object><xades:QualifyingProperties xmlns:xades="${XADES_NS}" Target="signature">` +
    props.embedded +
    `</xades:QualifyingProperties></ds:Object>` +
    `</ds:Signature></sac:SignatureInformation></sig:UBLDocumentSignatures>` +
    `</ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>`;

  return { extensions_xml: extensions, signature_base64: signature };
}
