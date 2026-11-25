import type Decimal from 'decimal.js';

import { formatAmount } from './jo-calc';
import type { JoInvoiceTotals, JoLineResult } from './jo-calc';

/*
 * UBL 2.1 writer for JoFotara. XML is produced by hand (no library): the
 * element order and names follow the official samples ("General tax
 * invoice", "General-Credit", "Income invoice", "Income-Credit") and the
 * technical guide v1.4. Pure functions, no I/O.
 */

/* ----------------------------- primitives ----------------------------- */

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  text: string | null;
  children: XmlNode[];
}

export function el(
  name: string,
  content?: string | XmlNode[] | null,
  attrs: Record<string, string> = {},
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

/* escapes the five XML characters and drops characters XML 1.0 forbids */
export function escapeXml(value: string): string {
  let out = '';

  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;

    if (!isXmlChar(code)) continue;

    switch (ch) {
      case '&':
        out += '&amp;';
        break;
      case '<':
        out += '&lt;';
        break;
      case '>':
        out += '&gt;';
        break;
      case '"':
        out += '&quot;';
        break;
      case "'":
        out += '&apos;';
        break;
      default:
        out += ch;
    }
  }

  return out;
}

export function renderNode(node: XmlNode, depth = 0): string {
  const pad = '\t'.repeat(depth);
  const attrs = Object.entries(node.attrs)
    .map(([key, value]) => ` ${key}="${escapeXml(value)}"`)
    .join('');

  if (node.children.length > 0) {
    const inner = node.children.map((c) => renderNode(c, depth + 1)).join('\n');

    return `${pad}<${node.name}${attrs}>\n${inner}\n${pad}</${node.name}>`;
  }

  return `${pad}<${node.name}${attrs}>${escapeXml(node.text ?? '')}</${node.name}>`;
}

/* ------------------------------- model ------------------------------- */

export type JoVariant = 'income' | 'general_sales' | 'special_sales';

export interface JoBuyer {
  name: string | null;
  identification: { scheme: string; value: string } | null;
  tax_number: string | null;
  postal_code: string | null;
  region_code: string | null;
  phone: string | null;
}

export interface JoModelLine {
  no: number;
  name: string;
  unit_code: string;
  calc: JoLineResult;
}

export interface JoModel {
  variant: JoVariant;
  is_credit: boolean;
  id: string;
  uuid: string;
  issue_date: string;
  /* "012": scope, payment (1 cash / 2 receivable), taxpayer type */
  type_code_name: string;
  note: string | null;
  currency: string;
  /* the currencyID attribute of every amount */
  currency_attr: string;
  icv: number;
  seller_tax_number: string;
  seller_name: string;
  activity_number: string;
  buyer: JoBuyer | null;
  reference: { id: string; uuid: string; total: string } | null;
  credit_reason: string | null;
  lines: JoModelLine[];
  totals: JoInvoiceTotals;
}

export const UBL_NAMESPACES: Record<string, string> = {
  xmlns: 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2',
  'xmlns:cac':
    'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2',
  'xmlns:cbc':
    'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
  'xmlns:ext':
    'urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2',
};

/* ------------------------------ sections ------------------------------ */

function sellerNode(m: JoModel): XmlNode {
  return el('cac:AccountingSupplierParty', [
    el('cac:Party', [
      el('cac:PostalAddress', [
        el('cac:Country', [el('cbc:IdentificationCode', 'JO')]),
      ]),
      el('cac:PartyTaxScheme', [
        el('cbc:CompanyID', m.seller_tax_number),
        el('cac:TaxScheme', [el('cbc:ID', 'VAT')]),
      ]),
      el('cac:PartyLegalEntity', [el('cbc:RegistrationName', m.seller_name)]),
    ]),
  ]);
}

/*
 * The buyer of a credit note (and of a retail sale without buyer data) is the
 * empty skeleton of the official samples: the authority takes the buyer from
 * the original invoice.
 */
function buyerNode(m: JoModel): XmlNode {
  const buyer = m.is_credit ? null : m.buyer;

  if (!buyer) {
    return el('cac:AccountingCustomerParty', [
      el('cac:Party', [
        el('cac:PostalAddress', [
          el('cac:Country', [el('cbc:IdentificationCode', 'JO')]),
        ]),
        el('cac:PartyTaxScheme', [el('cac:TaxScheme', [el('cbc:ID', 'VAT')])]),
        el('cac:PartyLegalEntity', []),
      ]),
    ]);
  }

  const party: XmlNode[] = [];

  if (buyer.identification) {
    party.push(
      el('cac:PartyIdentification', [
        el('cbc:ID', buyer.identification.value, {
          schemeID: buyer.identification.scheme,
        }),
      ]),
    );
  }

  const address: XmlNode[] = [];

  if (buyer.postal_code) address.push(el('cbc:PostalZone', buyer.postal_code));
  if (buyer.region_code) {
    address.push(el('cbc:CountrySubentityCode', buyer.region_code));
  }
  address.push(el('cac:Country', [el('cbc:IdentificationCode', 'JO')]));
  party.push(el('cac:PostalAddress', address));

  const scheme: XmlNode[] = [];

  if (buyer.tax_number) scheme.push(el('cbc:CompanyID', buyer.tax_number));
  scheme.push(el('cac:TaxScheme', [el('cbc:ID', 'VAT')]));
  party.push(el('cac:PartyTaxScheme', scheme));
  party.push(
    el(
      'cac:PartyLegalEntity',
      buyer.name ? [el('cbc:RegistrationName', buyer.name)] : [],
    ),
  );

  const customer: XmlNode[] = [el('cac:Party', party)];

  if (buyer.phone) {
    customer.push(
      el('cac:AccountingContact', [el('cbc:Telephone', buyer.phone)]),
    );
  }

  return el('cac:AccountingCustomerParty', customer);
}

function amount(m: JoModel, name: string, value: Decimal.Value): XmlNode {
  return el(name, formatAmount(value), { currencyID: m.currency_attr });
}

function vatCategory(
  category: string,
  percent: Decimal,
  withPercent: boolean,
): XmlNode {
  const children: XmlNode[] = [
    el('cbc:ID', category, { schemeAgencyID: '6', schemeID: 'UN/ECE 5305' }),
  ];

  if (withPercent) children.push(el('cbc:Percent', formatAmount(percent)));

  children.push(
    el('cac:TaxScheme', [
      el('cbc:ID', 'VAT', { schemeAgencyID: '6', schemeID: 'UN/ECE 5153' }),
    ]),
  );

  return el('cac:TaxCategory', children);
}

function invoiceTaxTotal(m: JoModel): XmlNode {
  const children: XmlNode[] = [amount(m, 'cbc:TaxAmount', m.totals.tax_total)];

  /* credit notes list the tax per category (guide page 49, "General-Credit") */
  if (m.is_credit) {
    for (const group of m.totals.groups) {
      children.push(
        el('cac:TaxSubtotal', [
          amount(m, 'cbc:TaxableAmount', group.taxable),
          amount(m, 'cbc:TaxAmount', group.tax),
          vatCategory(group.category, group.percent, true),
        ]),
      );
    }
  }

  return el('cac:TaxTotal', children);
}

function lineTaxTotal(m: JoModel, line: JoModelLine): XmlNode {
  const c = line.calc;
  const withTaxable = m.is_credit || m.variant === 'special_sales';
  const subtotals: XmlNode[] = [];

  if (m.variant === 'special_sales') {
    subtotals.push(
      el('cac:TaxSubtotal', [
        amount(m, 'cbc:TaxableAmount', c.line_extension),
        amount(m, 'cbc:TaxAmount', c.special_tax),
        el('cac:TaxCategory', [
          el('cbc:ID', 'S', { schemeAgencyID: '6', schemeID: 'UN/ECE 5305' }),
          el('cac:TaxScheme', [
            el('cbc:ID', 'OTH', {
              schemeAgencyID: '6',
              schemeID: 'UN/ECE 5153',
            }),
          ]),
        ]),
      ]),
    );
  }

  const vat: XmlNode[] = [];

  if (withTaxable) vat.push(amount(m, 'cbc:TaxableAmount', c.line_extension));

  vat.push(amount(m, 'cbc:TaxAmount', c.tax_amount));
  vat.push(vatCategory(c.category, c.percent, true));
  subtotals.push(el('cac:TaxSubtotal', vat));

  return el('cac:TaxTotal', [
    amount(m, 'cbc:TaxAmount', c.tax_amount),
    amount(m, 'cbc:RoundingAmount', c.rounding_amount),
    ...subtotals,
  ]);
}

function lineNode(m: JoModel, line: JoModelLine): XmlNode {
  const c = line.calc;
  const children: XmlNode[] = [
    el('cbc:ID', String(line.no)),
    el('cbc:InvoicedQuantity', formatAmount(c.quantity), {
      unitCode: line.unit_code,
    }),
    amount(m, 'cbc:LineExtensionAmount', c.line_extension),
  ];

  if (m.variant !== 'income') children.push(lineTaxTotal(m, line));

  children.push(el('cac:Item', [el('cbc:Name', line.name)]));
  children.push(
    el('cac:Price', [
      amount(m, 'cbc:PriceAmount', c.unit_price),
      el('cac:AllowanceCharge', [
        el('cbc:ChargeIndicator', 'false'),
        el('cbc:AllowanceChargeReason', 'DISCOUNT'),
        amount(m, 'cbc:Amount', c.discount),
      ]),
    ]),
  );

  return el('cac:InvoiceLine', children);
}

/* ------------------------------ document ------------------------------ */

export function buildInvoiceTree(m: JoModel): XmlNode {
  const root: XmlNode[] = [
    el('cbc:ProfileID', 'reporting:1.0'),
    el('cbc:ID', m.id),
    el('cbc:UUID', m.uuid),
    el('cbc:IssueDate', m.issue_date),
    el('cbc:InvoiceTypeCode', m.is_credit ? '381' : '388', {
      name: m.type_code_name,
    }),
  ];

  if (m.note) root.push(el('cbc:Note', m.note));

  root.push(el('cbc:DocumentCurrencyCode', m.currency));
  root.push(el('cbc:TaxCurrencyCode', m.currency));

  if (m.is_credit && m.reference) {
    root.push(
      el('cac:BillingReference', [
        el('cac:InvoiceDocumentReference', [
          el('cbc:ID', m.reference.id),
          el('cbc:UUID', m.reference.uuid),
          el('cbc:DocumentDescription', m.reference.total),
        ]),
      ]),
    );
  }

  root.push(
    el('cac:AdditionalDocumentReference', [
      el('cbc:ID', 'ICV'),
      el('cbc:UUID', String(m.icv)),
    ]),
  );
  root.push(sellerNode(m));
  root.push(buyerNode(m));
  root.push(
    el('cac:SellerSupplierParty', [
      el('cac:Party', [
        el('cac:PartyIdentification', [el('cbc:ID', m.activity_number)]),
      ]),
    ]),
  );

  if (m.is_credit) {
    root.push(
      el('cac:PaymentMeans', [
        el('cbc:PaymentMeansCode', '10', { listID: 'UN/ECE 4461' }),
        el('cbc:InstructionNote', m.credit_reason ?? ''),
      ]),
    );
  }

  root.push(
    el('cac:AllowanceCharge', [
      el('cbc:ChargeIndicator', 'false'),
      el('cbc:AllowanceChargeReason', 'discount'),
      amount(m, 'cbc:Amount', m.totals.allowance_total),
    ]),
  );

  if (m.variant !== 'income') root.push(invoiceTaxTotal(m));

  const monetary: XmlNode[] = [
    amount(m, 'cbc:TaxExclusiveAmount', m.totals.tax_exclusive),
    amount(m, 'cbc:TaxInclusiveAmount', m.totals.tax_inclusive),
    amount(m, 'cbc:AllowanceTotalAmount', m.totals.allowance_total),
  ];

  if (m.is_credit) {
    monetary.push(
      el('cbc:PrepaidAmount', '0', { currencyID: m.currency_attr }),
    );
  }

  monetary.push(amount(m, 'cbc:PayableAmount', m.totals.payable));
  root.push(el('cac:LegalMonetaryTotal', monetary));

  for (const line of m.lines) root.push(lineNode(m, line));

  return el('Invoice', root, UBL_NAMESPACES);
}

export function renderInvoiceXml(m: JoModel): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${renderNode(buildInvoiceTree(m))}\n`;
}
