import { UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';

import { ERR } from '../../einvoicing.constants';
import type {
  BuiltDocument,
  NeutralInvoice,
  NeutralLine,
  NeutralParty,
  SettingsIssue,
} from '../adapter.types';

import { invoiceHash, NS } from './sa-c14n';
import { isValidVat, SA_EXEMPTION_REASONS } from './sa-config';
import type { SaConfig } from './sa-config';
import {
  calcSaInvoice,
  calcSaLine,
  formatMoney,
  formatPrice,
  formatQuantity,
} from './sa-calc';
import type { SaCategory, SaLineResult, SaTotals } from './sa-calc';
import { buildQr } from './sa-qr';
import { buildSignatureBlock } from './sa-sign';
import type { SaCertificate } from './sa-sign';
import { el, renderCompact } from './sa-xml';
import type { XmlNode } from './sa-xml';

/*
 * NeutralInvoice -> ZATCA UBL 2.1 invoice, hashed, signed and with its QR.
 *
 * Sources: ZATCA XML Implementation Standard (19 May 2023), Security Features
 * Implementation Standards, the SDK sample documents. Notes (credit 381 / debit
 * 383) are <Invoice> documents, like the SDK samples. Pure, synchronous.
 */

export type SaTypeCode = '388' | '381' | '383';
export type SaMode = 'standard' | 'simplified';

/* hash of the "previous invoice" of the very first document: base64( hex( SHA-256("0") ) ) */
export const SA_SEED_PIH =
  'NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==';

const INVOICE_NS = 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2';
const EXT_PLACEHOLDER = '@@SA_UBL_EXTENSIONS@@';
const QR_PLACEHOLDER = '@@SA_QR@@';
const CURRENCY = 'SAR';
const DEADLINE_HOURS = 24;

const PAYMENT_CODE: Record<NeutralInvoice['payment_method'], string> = {
  cash: '10',
  card: '48',
  credit: '30',
  other: '1',
};

const CATEGORY_OF: Record<NeutralLine['tax_category'], SaCategory> = {
  standard: 'S',
  zero_rated: 'Z',
  exempt: 'E',
};

const ALLOWED_RATES = ['15', '5'];

export interface SaIdentity {
  certificate: SaCertificate;
  private_key_pem: string;
}

export interface SaBuildOptions {
  /* PIH: hash of the previous document of this unit (SA_SEED_PIH for the first) */
  previous_hash: string;
  /* the compliance checks build debit notes / both modes */
  type_code?: SaTypeCode;
  mode?: SaMode;
  signing_time?: Date;
}

export interface SaBuiltInvoice {
  xml: string;
  hash: string;
  qr: string;
  mode: SaMode;
  type_code: SaTypeCode;
  totals: SaTotals;
  summary: { net: string; tax: string; total: string };
  /* simplified invoices must be reported within 24 hours of the issue time */
  deadline_at: string | null;
}

/* --------------------------- time and party helpers --------------------------- */

export interface IssueStamp {
  date: string;
  time: string;
  qr_timestamp: string;
  instant: Date;
}

export function issueStamp(iso: string, cfg: SaConfig): IssueStamp | null {
  const instant = new Date(iso);

  if (Number.isNaN(instant.getTime())) return null;

  const offset = cfg.use_utc_timestamps ? 0 : cfg.utc_offset_minutes;
  const local = new Date(instant.getTime() + offset * 60000).toISOString();
  const date = local.slice(0, 10);
  const time = local.slice(11, 19);
  const zone = cfg.use_utc_timestamps ? 'Z' : '';

  return {
    date,
    time: `${time}${zone}`,
    qr_timestamp: `${date}T${time}${zone}`,
    instant,
  };
}

export function typeCodeOf(input: NeutralInvoice): SaTypeCode {
  return input.document_kind === 'credit_note' ? '381' : '388';
}

export function modeOf(input: NeutralInvoice, cfg: SaConfig): SaMode {
  if (cfg.invoice_mode === 'simplified_only') return 'simplified';

  return isValidVat(input.buyer?.tax_number) ? 'standard' : 'simplified';
}

function sellerOf(
  input: NeutralInvoice,
  cfg: SaConfig,
): { name: string | null; vat: string | null } {
  return {
    name: cfg.seller_name ?? input.seller.legal_name,
    vat: cfg.seller_vat_number ?? input.seller.tax_number,
  };
}

function issue(field: string, code: string, message: string): SettingsIssue {
  return { field, code, message };
}

function isPositive(value: string): boolean {
  try {
    return new Decimal(value).gt(0);
  } catch {
    return false;
  }
}

function isNonNegative(value: string): boolean {
  try {
    return new Decimal(value).gte(0);
  } catch {
    return false;
  }
}

/* ------------------------------ validation ------------------------------ */

function validateLine(line: NeutralLine, cfg: SaConfig): SettingsIssue[] {
  const errors: SettingsIssue[] = [];
  const at = `lines[${String(line.line_no)}]`;

  if (line.name.trim().length === 0) {
    errors.push(
      issue(`${at}.name`, 'SA_LINE_NAME', 'The item name is required.'),
    );
  }

  if (!isPositive(line.quantity)) {
    errors.push(
      issue(`${at}.quantity`, 'SA_LINE_QTY', 'The quantity must be positive.'),
    );
  }

  if (!isNonNegative(line.unit_price)) {
    errors.push(
      issue(
        `${at}.unit_price`,
        'SA_LINE_PRICE',
        'The unit price cannot be negative.',
      ),
    );
  }

  if (!isNonNegative(line.discount_amount)) {
    errors.push(
      issue(
        `${at}.discount_amount`,
        'SA_LINE_DISCOUNT',
        'The discount cannot be negative.',
      ),
    );
  } else if (isPositive(line.quantity) && isNonNegative(line.unit_price)) {
    const gross = new Decimal(line.quantity).times(line.unit_price);

    if (new Decimal(line.discount_amount).gt(gross.plus('0.005'))) {
      errors.push(
        issue(
          `${at}.discount_amount`,
          'SA_LINE_DISCOUNT',
          'The line discount is more than the line amount.',
        ),
      );
    }
  }

  const percent = new Decimal(line.tax_rate || '0');

  if (line.tax_category === 'standard') {
    if (!ALLOWED_RATES.includes(percent.toFixed(0)) || !percent.isInteger()) {
      errors.push(
        issue(
          `${at}.tax_rate`,
          'SA_TAX_RATE',
          `VAT ${percent.toString()}% is not a Saudi rate (15 or 5).`,
        ),
      );
    }
  } else {
    const code =
      line.tax_category === 'zero_rated'
        ? cfg.zero_rated_reason_code
        : cfg.exempt_reason_code;
    const key =
      line.tax_category === 'zero_rated'
        ? 'zero_rated_reason_code'
        : 'exempt_reason_code';

    if (!code || SA_EXEMPTION_REASONS[code] === undefined) {
      errors.push(
        issue(
          `config.${key}`,
          'SA_EXEMPTION_REASON',
          `A ${line.tax_category} line needs config.${key} (a VATEX-SA code, for example VATEX-SA-32).`,
        ),
      );
    }
  }

  return errors;
}

function validateBuyer(buyer: NeutralParty | null): SettingsIssue[] {
  const errors: SettingsIssue[] = [];
  const address = buyer?.address ?? null;

  if (!buyer?.legal_name || buyer.legal_name.trim().length === 0) {
    errors.push(
      issue(
        'buyer.legal_name',
        'SA_BUYER_NAME',
        'A standard invoice needs the buyer name.',
      ),
    );
  }

  if (!isValidVat(buyer?.tax_number)) {
    errors.push(
      issue(
        'buyer.tax_number',
        'SA_BUYER_VAT',
        'The buyer VAT number must be 15 digits starting and ending with 3.',
      ),
    );
  }

  if (!address?.line1) {
    errors.push(
      issue(
        'buyer.address.line1',
        'SA_BUYER_ADDRESS',
        'The buyer street is required.',
      ),
    );
  }

  if (!address?.building_number || !/^\d{4}$/.test(address.building_number)) {
    errors.push(
      issue(
        'buyer.address.building_number',
        'SA_BUYER_ADDRESS',
        'The buyer building number (4 digits) is required.',
      ),
    );
  }

  if (!address?.district) {
    errors.push(
      issue(
        'buyer.address.district',
        'SA_BUYER_ADDRESS',
        'The buyer district is required.',
      ),
    );
  }

  if (!address?.city) {
    errors.push(
      issue(
        'buyer.address.city',
        'SA_BUYER_ADDRESS',
        'The buyer city is required.',
      ),
    );
  }

  if (!address?.postal_code || !/^\d{5}$/.test(address.postal_code)) {
    errors.push(
      issue(
        'buyer.address.postal_code',
        'SA_BUYER_ADDRESS',
        'The buyer postal code (5 digits) is required.',
      ),
    );
  }

  return errors;
}

export function validateSaInvoice(
  input: NeutralInvoice,
  cfg: SaConfig,
  mode: SaMode,
  typeCode: SaTypeCode,
  previousHash: string | null,
): SettingsIssue[] {
  const errors: SettingsIssue[] = [];
  const seller = sellerOf(input, cfg);

  if (!isValidVat(seller.vat)) {
    errors.push(
      issue(
        'seller.tax_number',
        'SA_SELLER_VAT',
        'The seller VAT number must be 15 digits starting and ending with 3 (restaurant profile or config.seller_vat_number).',
      ),
    );
  }

  if (!seller.name) {
    errors.push(
      issue(
        'seller.legal_name',
        'SA_SELLER_NAME',
        'The seller registered name is missing.',
      ),
    );
  }

  const address: [string, string | null][] = [
    ['seller_crn', cfg.seller_crn],
    ['seller_street', cfg.seller_street],
    ['seller_building_number', cfg.seller_building_number],
    ['seller_district', cfg.seller_district],
    ['seller_city', cfg.seller_city],
    ['seller_postal_code', cfg.seller_postal_code],
  ];

  for (const [key, value] of address) {
    if (!value)
      errors.push(
        issue(`config.${key}`, 'SA_SELLER_ADDRESS', `${key} is required.`),
      );
  }

  if (
    cfg.seller_building_number &&
    !/^\d{4}$/.test(cfg.seller_building_number)
  ) {
    errors.push(
      issue(
        'config.seller_building_number',
        'SA_SELLER_ADDRESS',
        'The building number is 4 digits.',
      ),
    );
  }

  if (cfg.seller_postal_code && !/^\d{5}$/.test(cfg.seller_postal_code)) {
    errors.push(
      issue(
        'config.seller_postal_code',
        'SA_SELLER_ADDRESS',
        'The postal code is 5 digits.',
      ),
    );
  }

  if (input.currency_code !== CURRENCY) {
    errors.push(
      issue(
        'currency_code',
        'SA_CURRENCY',
        `ZATCA documents are in SAR; this sale is in ${input.currency_code}.`,
      ),
    );
  }

  if (issueStamp(input.issue_datetime, cfg) === null) {
    errors.push(
      issue(
        'issue_datetime',
        'SA_DATE',
        'The issue date and time are not valid.',
      ),
    );
  }

  if (!input.local_number || input.local_number.length > 60) {
    errors.push(
      issue(
        'local_number',
        'SA_ID',
        'The invoice number is missing or longer than 60 characters.',
      ),
    );
  }

  if (input.icv === null || input.icv < 1) {
    errors.push(
      issue('icv', 'SA_ICV', 'The invoice counter value (ICV) is missing.'),
    );
  }

  if (!previousHash) {
    errors.push(
      issue(
        'previous_hash',
        'SA_PIH',
        'The previous invoice hash (PIH) is missing.',
      ),
    );
  }

  if (input.lines.length === 0) {
    errors.push(issue('lines', 'SA_NO_LINES', 'The invoice has no lines.'));
  }

  for (const line of input.lines) errors.push(...validateLine(line, cfg));

  if (mode === 'standard') errors.push(...validateBuyer(input.buyer));

  if (typeCode !== '388') {
    if (!input.reference) {
      errors.push(
        issue(
          'reference',
          'SA_CREDIT_REFERENCE',
          'A credit / debit note needs the original invoice number.',
        ),
      );
    } else if (input.reference.reason.trim().length === 0) {
      errors.push(
        issue(
          'reference.reason',
          'SA_CREDIT_REASON',
          'The reason of the note is required.',
        ),
      );
    }
  }

  return errors;
}

/* ------------------------------ XML pieces ------------------------------ */

function amount(name: string, value: string): XmlNode {
  return el(name, value, [['currencyID', CURRENCY]]);
}

function taxScheme(withScheme: boolean): XmlNode {
  return el('cac:TaxScheme', [
    el(
      'cbc:ID',
      'VAT',
      withScheme
        ? [
            ['schemeID', 'UN/ECE 5153'],
            ['schemeAgencyID', '6'],
          ]
        : [],
    ),
  ]);
}

function address(parts: {
  street: string;
  building: string;
  district: string;
  city: string;
  postal: string;
}): XmlNode {
  return el('cac:PostalAddress', [
    el('cbc:StreetName', parts.street),
    el('cbc:BuildingNumber', parts.building),
    el('cbc:CitySubdivisionName', parts.district),
    el('cbc:CityName', parts.city),
    el('cbc:PostalZone', parts.postal),
    el('cac:Country', [el('cbc:IdentificationCode', 'SA')]),
  ]);
}

function supplierParty(cfg: SaConfig, name: string, vat: string): XmlNode {
  return el('cac:AccountingSupplierParty', [
    el('cac:Party', [
      el('cac:PartyIdentification', [
        el('cbc:ID', cfg.seller_crn ?? '', [['schemeID', 'CRN']]),
      ]),
      address({
        street: cfg.seller_street ?? '',
        building: cfg.seller_building_number ?? '',
        district: cfg.seller_district ?? '',
        city: cfg.seller_city ?? '',
        postal: cfg.seller_postal_code ?? '',
      }),
      el('cac:PartyTaxScheme', [el('cbc:CompanyID', vat), taxScheme(false)]),
      el('cac:PartyLegalEntity', [el('cbc:RegistrationName', name)]),
    ]),
  ]);
}

function customerParty(
  buyer: NeutralParty | null,
  mode: SaMode,
): XmlNode | null {
  const name = buyer?.legal_name?.trim() ?? '';

  if (mode === 'simplified' && name.length === 0) return null;

  const addr = buyer?.address ?? null;
  const children: XmlNode[] = [];

  if (mode === 'standard' && addr?.line1) {
    children.push(
      address({
        street: addr.line1,
        building: addr.building_number ?? '',
        district: addr.district ?? '',
        city: addr.city ?? '',
        postal: addr.postal_code ?? '',
      }),
    );
  }

  const vat = buyer?.tax_number;

  if (isValidVat(vat)) {
    children.push(
      el('cac:PartyTaxScheme', [el('cbc:CompanyID', vat), taxScheme(false)]),
    );
  }

  children.push(el('cac:PartyLegalEntity', [el('cbc:RegistrationName', name)]));

  return el('cac:AccountingCustomerParty', [el('cac:Party', children)]);
}

function taxCategory(
  category: SaCategory,
  percent: string,
  cfg: SaConfig,
  scheme: boolean,
): XmlNode {
  const idAttrs: [string, string][] = scheme
    ? [
        ['schemeID', 'UN/ECE 5305'],
        ['schemeAgencyID', '6'],
      ]
    : [];
  const children: XmlNode[] = [
    el('cbc:ID', category, idAttrs),
    el('cbc:Percent', percent),
  ];

  if (scheme && category !== 'S') {
    const code =
      (category === 'Z'
        ? cfg.zero_rated_reason_code
        : cfg.exempt_reason_code) ?? '';

    children.push(el('cbc:TaxExemptionReasonCode', code));
    children.push(
      el('cbc:TaxExemptionReason', SA_EXEMPTION_REASONS[code] ?? code),
    );
  }

  children.push(taxScheme(scheme));

  return el('cac:TaxCategory', children);
}

function invoiceLine(
  no: number,
  name: string,
  unit: string,
  calc: SaLineResult,
): XmlNode {
  const children: XmlNode[] = [
    el('cbc:ID', String(no)),
    el('cbc:InvoicedQuantity', formatQuantity(calc.quantity), [
      ['unitCode', unit],
    ]),
    amount('cbc:LineExtensionAmount', formatMoney(calc.line_extension)),
  ];

  if (calc.discount.gt(0)) {
    children.push(
      el('cac:AllowanceCharge', [
        el('cbc:ChargeIndicator', 'false'),
        el('cbc:AllowanceChargeReason', 'discount'),
        amount('cbc:Amount', formatMoney(calc.discount)),
      ]),
    );
  }

  children.push(
    el('cac:TaxTotal', [
      amount('cbc:TaxAmount', formatMoney(calc.tax)),
      amount('cbc:RoundingAmount', formatMoney(calc.line_total)),
    ]),
    el('cac:Item', [
      el('cbc:Name', name),
      el('cac:ClassifiedTaxCategory', [
        el('cbc:ID', calc.category),
        el('cbc:Percent', formatMoney(calc.percent)),
        taxScheme(false),
      ]),
    ]),
    el('cac:Price', [amount('cbc:PriceAmount', formatPrice(calc.unit_price))]),
  );

  return el('cac:InvoiceLine', children);
}

/* --------------------------------- build --------------------------------- */

export function toBuiltDocument(built: SaBuiltInvoice): BuiltDocument {
  return {
    format: 'xml',
    content: built.xml,
    content_type: 'application/xml',
    totals: built.summary,
    document_hash: built.hash,
    deadline_at: built.deadline_at ?? undefined,
    qr_payload: built.qr,
    qr_is_final: built.mode === 'simplified',
  };
}

export function buildSaInvoice(
  input: NeutralInvoice,
  cfg: SaConfig,
  identity: SaIdentity,
  opts: SaBuildOptions,
): SaBuiltInvoice {
  const mode = opts.mode ?? modeOf(input, cfg);
  const typeCode = opts.type_code ?? typeCodeOf(input);
  const errors = validateSaInvoice(
    input,
    cfg,
    mode,
    typeCode,
    opts.previous_hash,
  );
  const seller = sellerOf(input, cfg);
  const stamp = issueStamp(input.issue_datetime, cfg);

  if (errors.length > 0 || !seller.name || !seller.vat || !stamp) {
    throw new UnprocessableEntityException({
      code: ERR.VALIDATION_FAILED,
      message: `ZATCA validation failed: ${errors.map((e) => e.message).join(' ')}`,
      errors,
    });
  }

  const lines = input.lines.map((line) => {
    const category = CATEGORY_OF[line.tax_category];

    return {
      line,
      calc: calcSaLine({
        quantity: line.quantity,
        unit_price: line.unit_price,
        discount: line.discount_amount,
        category,
        percent: category === 'S' ? line.tax_rate : '0',
      }),
    };
  });
  const totals = calcSaInvoice(lines.map((l) => l.calc));
  const typeName = `${mode === 'standard' ? '01' : '02'}00000`;
  const header: XmlNode[] = [
    el('cbc:ProfileID', 'reporting:1.0'),
    el('cbc:ID', input.local_number),
    el('cbc:UUID', input.uuid),
    el('cbc:IssueDate', stamp.date),
    el('cbc:IssueTime', stamp.time),
    el('cbc:InvoiceTypeCode', typeCode, [['name', typeName]]),
    el('cbc:DocumentCurrencyCode', CURRENCY),
    el('cbc:TaxCurrencyCode', CURRENCY),
  ];

  if (typeCode !== '388' && input.reference) {
    header.push(
      el('cac:BillingReference', [
        el('cac:InvoiceDocumentReference', [
          el('cbc:ID', input.reference.local_number),
        ]),
      ]),
    );
  }

  header.push(
    el('cac:AdditionalDocumentReference', [
      el('cbc:ID', 'ICV'),
      el('cbc:UUID', String(input.icv ?? 0)),
    ]),
    el('cac:AdditionalDocumentReference', [
      el('cbc:ID', 'PIH'),
      el('cac:Attachment', [
        el('cbc:EmbeddedDocumentBinaryObject', opts.previous_hash, [
          ['mimeCode', 'text/plain'],
        ]),
      ]),
    ]),
    el('cac:AdditionalDocumentReference', [
      el('cbc:ID', 'QR'),
      el('cac:Attachment', [
        el('cbc:EmbeddedDocumentBinaryObject', QR_PLACEHOLDER, [
          ['mimeCode', 'text/plain'],
        ]),
      ]),
    ]),
    el('cac:Signature', [
      el('cbc:ID', 'urn:oasis:names:specification:ubl:signature:Invoice'),
      el(
        'cbc:SignatureMethod',
        'urn:oasis:names:specification:ubl:dsig:enveloped:xades',
      ),
    ]),
    supplierParty(cfg, seller.name, seller.vat),
  );

  const customer = customerParty(input.buyer, mode);

  if (customer) header.push(customer);

  const paymentChildren: XmlNode[] = [
    el('cbc:PaymentMeansCode', PAYMENT_CODE[input.payment_method]),
  ];

  if (typeCode !== '388' && input.reference) {
    paymentChildren.push(el('cbc:InstructionNote', input.reference.reason));
  }

  header.push(
    el('cac:Delivery', [
      el('cbc:ActualDeliveryDate', stamp.date),
      el('cbc:LatestDeliveryDate', stamp.date),
    ]),
    el('cac:PaymentMeans', paymentChildren),
    el('cac:TaxTotal', [
      amount('cbc:TaxAmount', formatMoney(totals.tax_total)),
    ]),
    el('cac:TaxTotal', [
      amount('cbc:TaxAmount', formatMoney(totals.tax_total)),
      ...totals.groups.map((g) =>
        el('cac:TaxSubtotal', [
          amount('cbc:TaxableAmount', formatMoney(g.taxable)),
          amount('cbc:TaxAmount', formatMoney(g.tax)),
          taxCategory(g.category, formatMoney(g.percent), cfg, true),
        ]),
      ),
    ]),
    el('cac:LegalMonetaryTotal', [
      amount('cbc:LineExtensionAmount', formatMoney(totals.line_extension)),
      amount('cbc:TaxExclusiveAmount', formatMoney(totals.tax_exclusive)),
      amount('cbc:TaxInclusiveAmount', formatMoney(totals.tax_inclusive)),
      amount('cbc:AllowanceTotalAmount', formatMoney(totals.allowance_total)),
      amount('cbc:PrepaidAmount', formatMoney(totals.prepaid)),
      amount('cbc:PayableAmount', formatMoney(totals.payable)),
    ]),
    ...lines.map((l) =>
      invoiceLine(l.line.line_no, l.line.name, l.line.unit_code, l.calc),
    ),
  );

  const root = el(
    'Invoice',
    [el('ext:UBLExtensions', EXT_PLACEHOLDER), ...header],
    [
      ['xmlns', INVOICE_NS],
      ['xmlns:cac', NS.CAC],
      ['xmlns:cbc', NS.CBC],
      ['xmlns:ext', NS.EXT],
    ],
  );
  const declaration = '<?xml version="1.0" encoding="UTF-8"?>\n';
  const core = declaration + renderCompact(root);
  /* the placeholders sit inside the subtrees the hash ignores */
  const hash = invoiceHash(core);
  const signingTime =
    (opts.signing_time ?? new Date()).toISOString().slice(0, 19) + 'Z';
  const block = buildSignatureBlock({
    hash_base64: hash,
    signing_time: signingTime,
    certificate: identity.certificate,
    private_key_pem: identity.private_key_pem,
  });
  const qr = buildQr({
    seller_name: seller.name,
    vat_number: seller.vat,
    timestamp: stamp.qr_timestamp,
    total: formatMoney(totals.tax_inclusive),
    vat_total: formatMoney(totals.tax_total),
    hash_base64: hash,
    signature_base64: block.signature_base64,
    public_key_der: identity.certificate.public_key_der,
    certificate_signature_der:
      mode === 'simplified' ? identity.certificate.signature_der : null,
  });
  const xml = core
    .replace(
      `<ext:UBLExtensions>${EXT_PLACEHOLDER}</ext:UBLExtensions>`,
      () => block.extensions_xml,
    )
    .replace(QR_PLACEHOLDER, () => qr);

  if (invoiceHash(xml) !== hash) {
    throw new Error(
      'ZATCA document: the hash changed after signing (internal error)',
    );
  }

  const total = formatMoney(totals.tax_inclusive);
  const deadline =
    mode === 'simplified'
      ? new Date(
          stamp.instant.getTime() + DEADLINE_HOURS * 3600 * 1000,
        ).toISOString()
      : null;

  return {
    xml,
    hash,
    qr,
    mode,
    type_code: typeCode,
    totals,
    summary: {
      net: formatMoney(totals.tax_exclusive),
      tax: formatMoney(totals.tax_total),
      total,
    },
    deadline_at: deadline,
  };
}
