import { createHash } from 'crypto';

/*
 * Minimal XML parser + Canonical XML 1.1 (inclusive, without comments)
 * serializer, written for the ZATCA invoice hash. node:crypto has no XML
 * support and no npm package may be added.
 *
 * What it does:
 *   - parses well formed UTF-8 XML (elements, attributes, namespaces, text,
 *     CDATA, comments, predefined entities, character references);
 *   - removes the three subtrees ZATCA excludes from the hash (the XPath
 *     transforms of the signature): ext:UBLExtensions, cac:Signature and the
 *     cac:AdditionalDocumentReference whose cbc:ID is "QR";
 *   - writes the rest as C14N 1.1: namespace declarations sorted and only
 *     where needed, attributes sorted by (namespace uri, local name), empty
 *     elements expanded, line breaks normalized, text / attribute escaping.
 *
 * Limitations (documented in NOTES.md): no DTD / entity declarations (an error),
 * no processing instructions inside the document (an error), no xml:base /
 * xml:id handling (C14N 1.1 differs from 1.0 only there), UTF-8 input only,
 * comments are dropped (C14N "without comments"). It is meant for the documents
 * this module writes and for ZATCA samples, not as a general XML library.
 */

export const NS = {
  CBC: 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
  CAC: 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2',
  EXT: 'urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2',
} as const;

export interface XAttr {
  qname: string;
  uri: string;
  local: string;
  value: string;
}

export interface XElement {
  kind: 'element';
  qname: string;
  uri: string;
  local: string;
  /* namespace declarations written on this element: prefix ('' = default) -> uri */
  declared: Map<string, string>;
  attrs: XAttr[];
  children: XNode[];
}

export interface XText {
  kind: 'text';
  value: string;
}

export type XNode = XElement | XText;

/* ------------------------------- parser ------------------------------- */

const ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

function decodeEntities(raw: string): string {
  return raw.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g,
    (_all, name: string) => {
      if (name.startsWith('#x'))
        return String.fromCodePoint(parseInt(name.slice(2), 16));
      if (name.startsWith('#'))
        return String.fromCodePoint(parseInt(name.slice(1), 10));

      const known = ENTITIES[name];

      if (known === undefined) throw new Error(`XML: unknown entity &${name};`);

      return known;
    },
  );
}

function isNameChar(ch: string): boolean {
  return /[A-Za-z0-9_.:-]/.test(ch) || (ch.codePointAt(0) ?? 0) >= 0x80;
}

class Parser {
  private pos = 0;

  constructor(private readonly src: string) {}

  parseDocument(): XElement {
    this.skipProlog();

    const root = this.parseElement(
      new Map<string, string>([
        ['xml', 'http://www.w3.org/XML/1998/namespace'],
      ]),
    );

    this.skipMisc();

    if (this.pos < this.src.length)
      throw new Error('XML: content after the root element');

    return root;
  }

  private fail(message: string): never {
    throw new Error(`XML: ${message} at offset ${String(this.pos)}`);
  }

  private startsWith(text: string): boolean {
    return this.src.startsWith(text, this.pos);
  }

  private skipSpace(): void {
    while (this.pos < this.src.length && /\s/.test(this.src.charAt(this.pos)))
      this.pos += 1;
  }

  private skipUntil(end: string): void {
    const at = this.src.indexOf(end, this.pos);

    if (at < 0) this.fail(`missing ${end}`);

    this.pos = at + end.length;
  }

  private skipMisc(): void {
    for (;;) {
      this.skipSpace();

      if (this.startsWith('<!--')) this.skipUntil('-->');
      else return;
    }
  }

  private skipProlog(): void {
    this.skipSpace();

    if (this.startsWith('<?xml')) this.skipUntil('?>');

    this.skipMisc();

    if (this.startsWith('<!DOCTYPE')) this.fail('DOCTYPE is not supported');
    if (this.startsWith('<?'))
      this.fail('processing instructions are not supported');
  }

  private readName(): string {
    const start = this.pos;

    while (this.pos < this.src.length && isNameChar(this.src.charAt(this.pos)))
      this.pos += 1;

    if (this.pos === start) this.fail('name expected');

    return this.src.slice(start, this.pos);
  }

  private parseElement(parentScope: Map<string, string>): XElement {
    if (this.src.charAt(this.pos) !== '<') this.fail('element expected');

    this.pos += 1;

    const qname = this.readName();
    const declared = new Map<string, string>();
    const rawAttrs: { qname: string; value: string }[] = [];

    for (;;) {
      this.skipSpace();

      const ch = this.src.charAt(this.pos);

      if (ch === '/' || ch === '>') break;

      const name = this.readName();

      this.skipSpace();

      if (this.src.charAt(this.pos) !== '=') this.fail('= expected');

      this.pos += 1;
      this.skipSpace();

      const quote = this.src.charAt(this.pos);

      if (quote !== '"' && quote !== "'") this.fail('quote expected');

      const end = this.src.indexOf(quote, this.pos + 1);

      if (end < 0) this.fail('unterminated attribute');

      /* attribute value normalization: literal tab / line breaks become spaces */
      const raw = this.src.slice(this.pos + 1, end).replace(/[\t\n\r]/g, ' ');
      const value = decodeEntities(raw);

      this.pos = end + 1;

      if (name === 'xmlns') declared.set('', value);
      else if (name.startsWith('xmlns:')) declared.set(name.slice(6), value);
      else rawAttrs.push({ qname: name, value });
    }

    const scope = new Map(parentScope);

    for (const [prefix, uri] of declared) scope.set(prefix, uri);

    const resolve = (
      name: string,
      isAttribute: boolean,
    ): { uri: string; local: string } => {
      const colon = name.indexOf(':');

      if (colon < 0) {
        return { uri: isAttribute ? '' : (scope.get('') ?? ''), local: name };
      }

      const prefix = name.slice(0, colon);
      const uri = scope.get(prefix);

      if (uri === undefined) this.fail(`unbound prefix ${prefix}`);

      return { uri, local: name.slice(colon + 1) };
    };
    const own = resolve(qname, false);
    const element: XElement = {
      kind: 'element',
      qname,
      uri: own.uri,
      local: own.local,
      declared,
      attrs: rawAttrs.map((a) => {
        const r = resolve(a.qname, true);

        return { qname: a.qname, uri: r.uri, local: r.local, value: a.value };
      }),
      children: [],
    };

    if (this.startsWith('/>')) {
      this.pos += 2;

      return element;
    }

    this.pos += 1; /* > */

    for (;;) {
      if (this.pos >= this.src.length) this.fail(`unclosed element ${qname}`);

      if (this.startsWith('</')) {
        this.pos += 2;

        const closing = this.readName();

        if (closing !== qname)
          this.fail(`mismatched </${closing}> for <${qname}>`);

        this.skipSpace();

        if (this.src.charAt(this.pos) !== '>') this.fail('> expected');

        this.pos += 1;

        return element;
      }

      if (this.startsWith('<!--')) {
        this.skipUntil('-->');
        continue;
      }

      if (this.startsWith('<![CDATA[')) {
        const end = this.src.indexOf(']]>', this.pos);

        if (end < 0) this.fail('unterminated CDATA');

        this.addText(element, this.src.slice(this.pos + 9, end));
        this.pos = end + 3;
        continue;
      }

      if (this.startsWith('<?'))
        this.fail('processing instructions are not supported');

      if (this.src.charAt(this.pos) === '<') {
        element.children.push(this.parseElement(scope));
        continue;
      }

      const next = this.src.indexOf('<', this.pos);
      const stop = next < 0 ? this.src.length : next;

      this.addText(element, decodeEntities(this.src.slice(this.pos, stop)));
      this.pos = stop;
    }
  }

  private addText(element: XElement, value: string): void {
    if (value.length === 0) return;

    const last = element.children[element.children.length - 1] as
      XNode | undefined;

    if (last?.kind === 'text') last.value += value;
    else element.children.push({ kind: 'text', value });
  }
}

export function parseXml(xml: string): XElement {
  const text = (xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  return new Parser(text).parseDocument();
}

/* ---------------------------- canonical form ---------------------------- */

function escapeCanonText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#xD;');
}

function escapeCanonAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/"/g, '&quot;')
    .replace(/\t/g, '&#x9;')
    .replace(/\n/g, '&#xA;')
    .replace(/\r/g, '&#xD;');
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;

  return a > b ? 1 : 0;
}

function writeElement(
  element: XElement,
  parentScope: Map<string, string>,
  parentRendered: Map<string, string>,
  out: string[],
): void {
  const scope = new Map(parentScope);

  for (const [prefix, uri] of element.declared) scope.set(prefix, uri);

  const rendered = new Map(parentRendered);
  const declarations: [string, string][] = [];
  const prefixes = [...scope.keys()]
    .filter((p) => p !== 'xml')
    .sort(compareStrings);

  for (const prefix of prefixes) {
    const uri = scope.get(prefix) ?? '';
    const before = rendered.get(prefix);

    if (prefix === '') {
      /* xmlns="" is only needed to undo a rendered default namespace */
      if ((before ?? '') === uri) continue;
    } else if (before === uri) {
      continue;
    }

    declarations.push([prefix, uri]);
    rendered.set(prefix, uri);
  }

  const attrs = [...element.attrs].sort((a, b) =>
    a.uri === b.uri
      ? compareStrings(a.local, b.local)
      : compareStrings(a.uri, b.uri),
  );

  out.push(`<${element.qname}`);

  for (const [prefix, uri] of declarations) {
    out.push(
      prefix === ''
        ? ` xmlns="${escapeCanonAttr(uri)}"`
        : ` xmlns:${prefix}="${escapeCanonAttr(uri)}"`,
    );
  }

  for (const attr of attrs)
    out.push(` ${attr.qname}="${escapeCanonAttr(attr.value)}"`);

  out.push('>');

  for (const child of element.children) {
    if (child.kind === 'text') out.push(escapeCanonText(child.value));
    else writeElement(child, scope, rendered, out);
  }

  out.push(`</${element.qname}>`);
}

/* C14N 1.1 (no comments) of the whole element tree */
export function canonicalize(root: XElement): string {
  const out: string[] = [];

  writeElement(root, new Map<string, string>(), new Map<string, string>(), out);

  return out.join('');
}

/* --------------------------- ZATCA hash rules --------------------------- */

function textOf(element: XElement): string {
  return element.children
    .map((c) => (c.kind === 'text' ? c.value : textOf(c)))
    .join('');
}

function isHashExcluded(element: XElement): boolean {
  if (element.uri === NS.EXT && element.local === 'UBLExtensions') return true;
  if (element.uri === NS.CAC && element.local === 'Signature') return true;

  if (
    element.uri === NS.CAC &&
    element.local === 'AdditionalDocumentReference'
  ) {
    return element.children.some(
      (c) =>
        c.kind === 'element' &&
        c.uri === NS.CBC &&
        c.local === 'ID' &&
        textOf(c) === 'QR',
    );
  }

  return false;
}

function stripExcluded(element: XElement): XElement {
  return {
    ...element,
    children: element.children
      .filter((c) => c.kind === 'text' || !isHashExcluded(c))
      .map((c) => (c.kind === 'text' ? c : stripExcluded(c))),
  };
}

/*
 * The text ZATCA hashes: the invoice without ext:UBLExtensions, cac:Signature
 * and the QR cac:AdditionalDocumentReference, in C14N 1.1.
 */
export function canonicalInvoice(xml: string): string {
  return canonicalize(stripExcluded(parseXml(xml)));
}

/* base64 of the raw SHA-256 digest (the invoiceHash of the API, PIH, QR tag 6) */
export function invoiceHash(xml: string): string {
  return createHash('sha256')
    .update(canonicalInvoice(xml), 'utf8')
    .digest('base64');
}

/* ------------------------------ small tools ------------------------------ */

export function findChild(
  element: XElement,
  uri: string,
  local: string,
): XElement | undefined {
  return element.children.find(
    (c): c is XElement =>
      c.kind === 'element' && c.uri === uri && c.local === local,
  );
}

export function textContent(element: XElement): string {
  return textOf(element);
}
