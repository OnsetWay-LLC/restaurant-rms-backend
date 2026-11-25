import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from 'crypto';

import {
  derBitString,
  derContext,
  derInteger,
  derOctetString,
  derOid,
  derPrintable,
  derSequence,
  derSet,
  derUtf8,
} from './sa-der';
import type { SaCurve } from './sa-config';

/*
 * Device key + PKCS#10 certificate request for the ZATCA compliance CSID,
 * built with node:crypto and a small DER writer (no openssl, no npm package).
 *
 * The request is the one ZATCA's own openssl config produces (also used by the
 * big ERP vendors):
 *
 *   subject            C=SA, OU=<branch>, O=<taxpayer>, CN=<unit name>
 *   extensionRequest   1.3.6.1.4.1.311.20.2 (certificateTemplateName) = PrintableString
 *                      subjectAltName = dirName { SN=1-<solution>|2-<model>|3-<uuid>,
 *                                                UID=<VAT number>, title=<invoice types 1100>,
 *                                                registeredAddress=<address>, businessCategory=<industry> }
 *   signature          ecdsa-with-SHA256 with the device key (proof of possession)
 *
 * Pure apart from the random key generation.
 */

const OID = {
  COUNTRY: '2.5.4.6',
  ORGANIZATION: '2.5.4.10',
  ORGANIZATIONAL_UNIT: '2.5.4.11',
  COMMON_NAME: '2.5.4.3',
  /* openssl's short name "SN" is the surname (2.5.4.4), not serialNumber (2.5.4.5): ZATCA's own config uses SN= */
  EGS_SERIAL: '2.5.4.4',
  TITLE: '2.5.4.12',
  REGISTERED_ADDRESS: '2.5.4.26',
  BUSINESS_CATEGORY: '2.5.4.15',
  USER_ID: '0.9.2342.19200300.100.1.1',
  EXTENSION_REQUEST: '1.2.840.113549.1.9.14',
  SUBJECT_ALT_NAME: '2.5.29.17',
  CERTIFICATE_TEMPLATE_NAME: '1.3.6.1.4.1.311.20.2',
  ECDSA_SHA256: '1.2.840.10045.4.3.2',
} as const;

export interface GeneratedKey {
  /* "BEGIN EC PRIVATE KEY" (SEC1), like `openssl ecparam -genkey` */
  private_key_pem: string;
  public_key_der: Buffer;
}

export function generateDeviceKey(curve: SaCurve): GeneratedKey {
  const pair = generateKeyPairSync('ec', {
    namedCurve: curve,
    privateKeyEncoding: { type: 'sec1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'der' },
  });

  return { private_key_pem: pair.privateKey, public_key_der: pair.publicKey };
}

export interface CsrSubject {
  common_name: string;
  organization_name: string;
  organization_unit: string;
  country: string;
  /* 1-<solution>|2-<model>|3-<uuid> */
  egs_serial: string;
  vat_number: string;
  /* TSCZ mask, for example 1100 */
  invoice_type_mask: string;
  registered_address: string;
  industry: string;
  template_name: string;
}

export function egsSerial(
  solution: string,
  model: string,
  uuid: string,
): string {
  return `1-${solution}|2-${model}|3-${uuid}`;
}

function rdn(oid: string, value: Buffer): Buffer {
  return derSet(derSequence(derOid(oid), value));
}

export function pemOfRequest(der: Buffer): string {
  const lines = der.toString('base64').match(/.{1,64}/g) ?? [];

  return `-----BEGIN CERTIFICATE REQUEST-----\n${lines.join('\n')}\n-----END CERTIFICATE REQUEST-----\n`;
}

export function buildCsr(
  privateKeyPem: string,
  subject: CsrSubject,
): { pem: string; der: Buffer } {
  const key = createPrivateKey(privateKeyPem);
  const spki = createPublicKey(key).export({ type: 'spki', format: 'der' });
  const name = derSequence(
    rdn(OID.COUNTRY, derPrintable(subject.country)),
    rdn(OID.ORGANIZATIONAL_UNIT, derUtf8(subject.organization_unit)),
    rdn(OID.ORGANIZATION, derUtf8(subject.organization_name)),
    rdn(OID.COMMON_NAME, derUtf8(subject.common_name)),
  );
  const alternativeName = derSequence(
    rdn(OID.EGS_SERIAL, derUtf8(subject.egs_serial)),
    rdn(OID.USER_ID, derUtf8(subject.vat_number)),
    rdn(OID.TITLE, derUtf8(subject.invoice_type_mask)),
    rdn(OID.REGISTERED_ADDRESS, derUtf8(subject.registered_address)),
    rdn(OID.BUSINESS_CATEGORY, derUtf8(subject.industry)),
  );
  const templateExtension = derSequence(
    derOid(OID.CERTIFICATE_TEMPLATE_NAME),
    derOctetString(derPrintable(subject.template_name)),
  );
  /* GeneralName directoryName is [4] EXPLICIT (Name is a CHOICE) */
  const sanExtension = derSequence(
    derOid(OID.SUBJECT_ALT_NAME),
    derOctetString(derSequence(derContext(4, alternativeName))),
  );
  const attributes = derContext(
    0,
    derSequence(
      derOid(OID.EXTENSION_REQUEST),
      derSet(derSequence(templateExtension, sanExtension)),
    ),
  );
  const info = derSequence(derInteger(0n), name, spki, attributes);
  const signature = sign('sha256', info, { key, dsaEncoding: 'der' });
  const request = derSequence(
    info,
    derSequence(derOid(OID.ECDSA_SHA256)),
    derBitString(signature),
  );

  return { pem: pemOfRequest(request), der: request };
}

/* the "csr" field of POST /compliance: the PEM text, base64 encoded */
export function csrRequestField(pem: string): string {
  return Buffer.from(pem, 'utf8').toString('base64');
}
