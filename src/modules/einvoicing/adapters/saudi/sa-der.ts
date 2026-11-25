/*
 * Minimal ASN.1 DER writer / reader (node:crypto has no CSR or certificate
 * builder and no npm package may be added). Only what ZATCA needs:
 *   - the PKCS#10 certificate request (sa-csr.ts),
 *   - reading a certificate: the signature value (QR tag 9),
 *   - the self-signed certificate of the mock gateway (sa-mock.ts).
 * Pure functions, single byte tags only.
 */

export const TAG = {
  BOOLEAN: 0x01,
  INTEGER: 0x02,
  BIT_STRING: 0x03,
  OCTET_STRING: 0x04,
  OID: 0x06,
  UTF8_STRING: 0x0c,
  PRINTABLE_STRING: 0x13,
  IA5_STRING: 0x16,
  UTC_TIME: 0x17,
  SEQUENCE: 0x30,
  SET: 0x31,
} as const;

export function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);

  const bytes: number[] = [];
  let rest = length;

  while (rest > 0) {
    bytes.unshift(rest & 0xff);
    rest = Math.floor(rest / 256);
  }

  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export function der(tag: number, content: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([tag]),
    derLength(content.length),
    content,
  ]);
}

export function derSequence(...parts: Buffer[]): Buffer {
  return der(TAG.SEQUENCE, Buffer.concat(parts));
}

export function derSet(...parts: Buffer[]): Buffer {
  return der(TAG.SET, Buffer.concat(parts));
}

/* [n] constructed, context specific (explicit tagging or IMPLICIT SET) */
export function derContext(n: number, ...parts: Buffer[]): Buffer {
  return der(0xa0 | n, Buffer.concat(parts));
}

export function derOid(dotted: string): Buffer {
  const arcs = dotted.split('.').map((part) => Number(part));

  if (arcs.length < 2 || arcs.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Invalid OID ${dotted}`);
  }

  const bytes: number[] = [arcs[0] * 40 + arcs[1]];

  for (const arc of arcs.slice(2)) {
    const chunk: number[] = [arc & 0x7f];
    let rest = Math.floor(arc / 128);

    while (rest > 0) {
      chunk.unshift((rest & 0x7f) | 0x80);
      rest = Math.floor(rest / 128);
    }

    bytes.push(...chunk);
  }

  return der(TAG.OID, Buffer.from(bytes));
}

export function derInteger(value: bigint): Buffer {
  if (value < 0n) throw new Error('Negative INTEGER is not supported');

  let hex = value.toString(16);

  if (hex.length % 2 === 1) hex = `0${hex}`;

  let bytes = Buffer.from(hex, 'hex');

  /* a leading 1 bit would make the number negative */
  if (bytes[0] >= 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);

  return der(TAG.INTEGER, bytes);
}

export function derUtf8(text: string): Buffer {
  return der(TAG.UTF8_STRING, Buffer.from(text, 'utf8'));
}

export function derPrintable(text: string): Buffer {
  return der(TAG.PRINTABLE_STRING, Buffer.from(text, 'ascii'));
}

export function derIa5(text: string): Buffer {
  return der(TAG.IA5_STRING, Buffer.from(text, 'ascii'));
}

export function derOctetString(content: Buffer): Buffer {
  return der(TAG.OCTET_STRING, content);
}

export function derBitString(content: Buffer): Buffer {
  return der(TAG.BIT_STRING, Buffer.concat([Buffer.from([0]), content]));
}

/* yyMMddHHmmssZ, valid for the years 1950 - 2049 */
export function derUtcTime(date: Date): Buffer {
  const iso = date.toISOString();
  const text = `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;

  return der(TAG.UTC_TIME, Buffer.from(text, 'ascii'));
}

/* ------------------------------- reader ------------------------------- */

export interface DerNode {
  tag: number;
  /* the whole TLV, header included */
  raw: Buffer;
  content: Buffer;
}

export function readDer(
  buffer: Buffer,
  offset = 0,
): { node: DerNode; next: number } {
  if (offset + 2 > buffer.length) throw new Error('DER: truncated header');

  const tag = buffer[offset];
  let length = buffer[offset + 1];
  let position = offset + 2;

  if (length >= 0x80) {
    const count = length & 0x7f;

    if (count === 0 || count > 4 || position + count > buffer.length) {
      throw new Error('DER: unsupported length');
    }

    length = 0;

    for (let i = 0; i < count; i += 1) {
      length = length * 256 + buffer[position + i];
    }

    position += count;
  }

  if (position + length > buffer.length)
    throw new Error('DER: truncated content');

  return {
    node: {
      tag,
      raw: buffer.subarray(offset, position + length),
      content: buffer.subarray(position, position + length),
    },
    next: position + length,
  };
}

export function derChildren(node: DerNode): DerNode[] {
  const children: DerNode[] = [];
  let offset = 0;

  while (offset < node.content.length) {
    const read = readDer(node.content, offset);

    children.push(read.node);
    offset = read.next;
  }

  return children;
}

/* the DER-encoded ECDSA signature of a certificate (BIT STRING, unused bits dropped) */
export function certificateSignature(certificateDer: Buffer): Buffer {
  const certificate = readDer(certificateDer).node;
  const parts = derChildren(certificate);

  if (parts.length !== 3 || parts[2].tag !== TAG.BIT_STRING) {
    throw new Error('Not an X.509 certificate');
  }

  return parts[2].content.subarray(1);
}
