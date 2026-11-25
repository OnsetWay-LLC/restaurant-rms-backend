/*
 * Compact XML writer for the ZATCA UBL document. No whitespace is written
 * between elements: the invoice hash is taken over the canonical form of a
 * document from which three subtrees are removed, and whitespace text nodes
 * next to a removed subtree would otherwise make the hash depend on the
 * pretty printing. Pure functions.
 */

export interface XmlNode {
  name: string;
  attrs: [string, string][];
  text: string | null;
  children: XmlNode[];
}

export function el(
  name: string,
  content?: string | XmlNode[] | null,
  attrs: [string, string][] = [],
): XmlNode {
  if (Array.isArray(content)) {
    return { name, attrs, text: null, children: content };
  }

  return { name, attrs, text: content ?? null, children: [] };
}

function isXmlChar(code: number): boolean {
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

function clean(value: string): string {
  let out = '';

  for (const ch of value) {
    if (isXmlChar(ch.codePointAt(0) ?? 0)) out += ch;
  }

  return out;
}

export function escapeText(value: string): string {
  return clean(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#xD;');
}

export function escapeAttr(value: string): string {
  return clean(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/"/g, '&quot;')
    .replace(/\t/g, '&#x9;')
    .replace(/\n/g, '&#xA;')
    .replace(/\r/g, '&#xD;');
}

export function renderCompact(node: XmlNode): string {
  const attrs = node.attrs
    .map(([key, value]) => ` ${key}="${escapeAttr(value)}"`)
    .join('');

  if (node.children.length > 0) {
    return `<${node.name}${attrs}>${node.children.map(renderCompact).join('')}</${node.name}>`;
  }

  return `<${node.name}${attrs}>${escapeText(node.text ?? '')}</${node.name}>`;
}
