/*
 * ZATCA QR code: TLV (tag, length, value), one byte tag and one byte length,
 * Base64 of the byte array (at most 700 characters). Phase 2 simplified
 * invoices carry tags 1-9, standard invoices 1-8 (ZATCA adds its own QR when it
 * clears the invoice). Pure functions.
 *
 *   1 seller name (UTF-8)            6 SHA-256 invoice hash (32 raw bytes)
 *   2 VAT registration number        7 ECDSA signature of the hash (DER)
 *   3 timestamp (ISO 8601)           8 ECDSA public key (DER SubjectPublicKeyInfo)
 *   4 invoice total with VAT         9 signature of the ZATCA technical CA over the
 *   5 VAT total                        certificate (simplified invoices only)
 */

export interface QrFields {
  seller_name: string;
  vat_number: string;
  timestamp: string;
  total: string;
  vat_total: string;
  /* base64 of the 32 byte SHA-256 digest */
  hash_base64: string;
  /* base64 of the DER ECDSA signature */
  signature_base64: string;
  public_key_der: Buffer;
  /* only for simplified invoices */
  certificate_signature_der: Buffer | null;
}

export interface QrEntry {
  tag: number;
  value: Buffer;
}

const MAX_VALUE = 255;

/* cut UTF-8 text to at most `max` bytes without splitting a character */
export function truncateUtf8(text: string, max: number): Buffer {
  const full = Buffer.from(text, 'utf8');

  if (full.length <= max) return full;

  let end = max;

  /* 10xxxxxx bytes are continuation bytes: step back to the start of a character */
  while (end > 0 && (full[end] & 0xc0) === 0x80) end -= 1;

  return full.subarray(0, end);
}

export function tlv(tag: number, value: Buffer): Buffer {
  if (value.length > MAX_VALUE) {
    throw new Error(
      `QR tag ${String(tag)} is ${String(value.length)} bytes, the maximum is 255`,
    );
  }

  return Buffer.concat([Buffer.from([tag, value.length]), value]);
}

export function buildQr(fields: QrFields): string {
  const parts: Buffer[] = [
    tlv(1, truncateUtf8(fields.seller_name, MAX_VALUE)),
    tlv(2, Buffer.from(fields.vat_number, 'utf8')),
    tlv(3, Buffer.from(fields.timestamp, 'utf8')),
    tlv(4, Buffer.from(fields.total, 'utf8')),
    tlv(5, Buffer.from(fields.vat_total, 'utf8')),
    tlv(6, Buffer.from(fields.hash_base64, 'base64')),
    tlv(7, Buffer.from(fields.signature_base64, 'base64')),
    tlv(8, fields.public_key_der),
  ];

  if (fields.certificate_signature_der) {
    parts.push(tlv(9, fields.certificate_signature_der));
  }

  const base64 = Buffer.concat(parts).toString('base64');

  if (base64.length > 700) {
    throw new Error(
      'The QR code is longer than the 700 characters ZATCA allows',
    );
  }

  return base64;
}

export function decodeQr(base64: string): QrEntry[] {
  const bytes = Buffer.from(base64, 'base64');
  const entries: QrEntry[] = [];
  let offset = 0;

  while (offset < bytes.length) {
    if (offset + 2 > bytes.length) throw new Error('QR: truncated TLV header');

    const tag = bytes[offset];
    const length = bytes[offset + 1];

    if (offset + 2 + length > bytes.length)
      throw new Error('QR: truncated TLV value');

    entries.push({
      tag,
      value: bytes.subarray(offset + 2, offset + 2 + length),
    });
    offset += 2 + length;
  }

  return entries;
}
