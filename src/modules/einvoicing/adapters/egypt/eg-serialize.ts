import { createHash } from 'crypto';

/*
 * Egypt (ETA) - the document serialization ("canonicalization") that is hashed
 * and signed, and the receipt UUID. Pure functions.
 *
 * Source [OFF]: https://sdk.invoicing.eta.gov.eg/document-serialization-approach/
 *   1. walk the document recursively from its root,
 *   2. every property NAME becomes upper case (culture invariant),
 *   3. every VALUE is used exactly as it is in the input (0.0 stays 0.0),
 *   4. every property name and every simple value is wrapped in double quotes,
 *   5. JSON array: the array name once, then for every element the array name
 *      again followed by the serialization of the element
 *        "TAXABLEITEMS""TAXABLEITEMS"<item 1>"TAXABLEITEMS"<item 2>
 *   6. the result is hashed with SHA-256 (UTF-8) and that hash is signed.
 * The signatures are added AFTER signing, so the root property `signatures`
 * is not part of the serialized text (the page of "Document Signature
 * Creation" signs "a document without signature element").
 *
 * Numbers: JSON.stringify and String() print the same shortest text for a JS
 * number, so the text that is sent equals the text that is serialized. The
 * builders only produce numbers with at most 5 decimals and no exponent.
 */

export interface EgObject {
  [key: string]: EgJson;
}
export type EgJson = string | number | boolean | null | EgJson[] | EgObject;

const ROOT_SKIPPED_KEY = 'signatures';

function simpleText(value: string | number | boolean | null): string {
  return value === null ? '""' : `"${String(value)}"`;
}

function serializeValue(value: EgJson): string {
  if (value === null || typeof value !== 'object') return simpleText(value);

  if (Array.isArray(value))
    return value.map((item) => serializeValue(item)).join('');

  let out = '';

  for (const [key, child] of Object.entries(value)) {
    const name = `"${key.toUpperCase()}"`;

    if (Array.isArray(child)) {
      out += name;

      for (const item of child) out += name + serializeValue(item);
    } else {
      out += name + serializeValue(child);
    }
  }

  return out;
}

/* the canonical text of a document: the root `signatures` property is left out */
export function serializeEta(document: EgObject): string {
  const copy: EgObject = {};

  for (const [key, value] of Object.entries(document)) {
    if (key !== ROOT_SKIPPED_KEY) copy[key] = value;
  }

  return serializeValue(copy);
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256Bytes(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

/*
 * Receipt UUID [OFF: Receipt Issuance FAQ]: put every key field in the receipt,
 * including the UUID of the previous receipt of the same POS (and referenceUUID
 * for a return), set the receipt's own uuid to the empty string, serialize,
 * SHA-256, 64 character lower case hex.
 */
export function receiptUuid(receipt: EgObject): string {
  const header = receipt.header;

  if (header === null || typeof header !== 'object' || Array.isArray(header)) {
    throw new Error('The receipt has no header.');
  }

  const withEmptyUuid: EgObject = {
    ...receipt,
    header: { ...header, uuid: '' },
  };

  return sha256Hex(serializeEta(withEmptyUuid));
}

/* true when a stored value looks like a receipt UUID (64 hex) */
export function isReceiptUuid(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

/* unknown (JSON.parse) -> EgJson, null when the value holds something JSON cannot */
export function toEgJson(value: unknown): EgJson | undefined {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : undefined;

  if (Array.isArray(value)) {
    const items: EgJson[] = [];

    for (const item of value as unknown[]) {
      const converted = toEgJson(item);

      if (converted === undefined) return undefined;

      items.push(converted);
    }

    return items;
  }

  if (typeof value === 'object') {
    const out: EgObject = {};

    for (const [key, child] of Object.entries(value)) {
      const converted = toEgJson(child);

      if (converted === undefined) return undefined;

      out[key] = converted;
    }

    return out;
  }

  return undefined;
}

export function parseEgObject(text: string): EgObject | null {
  try {
    const parsed: unknown = JSON.parse(text);
    const converted = toEgJson(parsed);

    if (converted === null || converted === undefined) return null;
    if (typeof converted !== 'object' || Array.isArray(converted)) return null;

    return converted;
  } catch {
    return null;
  }
}
