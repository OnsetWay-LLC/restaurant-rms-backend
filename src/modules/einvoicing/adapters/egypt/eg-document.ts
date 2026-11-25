import { UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';

import { ERR } from '../../einvoicing.constants';
import type {
  AdapterSettings,
  BuiltDocument,
  NeutralInvoice,
  NeutralLine,
  NeutralParty,
  NeutralPaymentMethod,
  SettingsIssue,
} from '../adapter.types';

import {
  amountText,
  calcEgLine,
  calcEgTotals,
  EG_MONEY_DP,
  EG_RECEIPT_TAX_DP,
  toNumber,
} from './eg-calc';
import type { EgLineCalc, EgTotals } from './eg-calc';
import { EG_CHAIN_SEED, egUrls, parseEgConfig } from './eg-config';
import type { EgConfig } from './eg-config';
import { isReceiptUuid, receiptUuid } from './eg-serialize';
import type { EgJson, EgObject } from './eg-serialize';

/*
 * NeutralInvoice -> ETA JSON.
 *
 *   e-invoice  Invoice / Credit Note / Debit Note v1.0 (documentType I / C / D)   [OFF: invoice-v1-0, credit-note, debit-note pages]
 *   e-receipt  Coffee & Restaurant Receipt v1.2 (receiptType SC) and
 *              Coffee & Restaurant Return Receipt v1.2 (receiptType RC)          [OFF: receipt-v1-2, coffee-restaurant-*]
 *
 * The invoice is built UNSIGNED (the signature is added by the adapter at send
 * time, see eg-signer.ts); the receipt gets its UUID (SHA-256 of the canonical
 * receipt, chained to the previous receipt of the POS) here.
 */

export type EgDocType = 'I' | 'C' | 'D';
export type EgKind = 'invoice' | 'receipt';

export const EG_INVOICE_VERSION = '1.0';
export const EG_RECEIPT_VERSION = '1.2';
export const EG_RECEIPT_TYPE_SALE = 'SC';
export const EG_RECEIPT_TYPE_RETURN = 'RC';
/* a receipt must reach ETA within 24 hours [OFF: Receipt Issuance FAQ] */
export const EG_RECEIPT_DEADLINE_HOURS = 24;

/* ETA unit types [OFF: codes/unit-types]: PCE is not in the table, EA (each) is the piece */
const UNIT_TYPES: Record<string, string> = {
  PCE: 'EA',
  C62: 'EA',
  H87: 'EA',
  EA: 'EA',
  KGM: 'KGM',
  GRM: 'GRM',
  LTR: 'LTR',
  MLT: 'MLT',
  CTL: 'CTL',
  BOX: 'BOX',
  BX: 'BOX',
  PK: 'PK',
  PA: 'PA',
  BG: 'BG',
  BO: 'BO',
  DZN: 'DZN',
  SET: 'SET',
};

export function unitTypeOf(code: string): string {
  return UNIT_TYPES[code.toUpperCase()] ?? 'EA';
}

/* payment method codes [OFF: codes/payment-methods]: C cash, V visa, O others */
export function paymentCodeOf(method: NeutralPaymentMethod): string {
  if (method === 'cash') return 'C';
  if (method === 'card') return 'V';

  return 'O';
}

/* 2022-02-03T10:00:00Z (UTC, no milliseconds) */
export function etaDateTime(iso: string): string {
  const date = new Date(iso);

  if (Number.isNaN(date.getTime())) throw new Error(`Invalid date ${iso}`);

  return `${date.toISOString().slice(0, 19)}Z`;
}

/* the receipt UUID inside a stored authority reference "<receipt uuid>:<submission uuid>" */
export function receiptUuidOfReference(reference: string): string {
  return reference.split(':')[0];
}

export function isReceiptReference(
  reference: string | null | undefined,
): boolean {
  return (
    Boolean(reference) && isReceiptUuid(receiptUuidOfReference(reference ?? ''))
  );
}

/* ------------------------ which document is it? ------------------------ */

export function resolveEgKind(input: NeutralInvoice, cfg: EgConfig): EgKind {
  if (cfg.document_mode === 'invoice') return 'invoice';
  if (cfg.document_mode === 'receipt') return 'receipt';

  /* a credit note follows the kind of the document it credits */
  if (input.reference?.authority_reference) {
    return isReceiptReference(input.reference.authority_reference)
      ? 'receipt'
      : 'invoice';
  }

  if (input.buyer?.tax_number) return 'invoice';
  if (
    input.source_type === 'sal_invoice' ||
    input.source_type === 'sal_credit_note'
  )
    return 'invoice';
  if (input.source_type === 'sal_invoice_void') return 'invoice';

  return 'receipt';
}

/* ------------------------------ seller ------------------------------ */

export interface EgSeller {
  rin: string;
  name: string;
}

function resolveSeller(
  input: NeutralInvoice,
  cfg: EgConfig,
): { rin: string | null; name: string | null } {
  return {
    rin: cfg.seller_rin ?? input.seller.tax_number,
    name: cfg.seller_name ?? input.seller.legal_name,
  };
}

/* ----------------------------- validation ----------------------------- */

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

function validateLine(line: NeutralLine): SettingsIssue[] {
  const errors: SettingsIssue[] = [];
  const at = `lines[${String(line.line_no)}]`;

  if (line.name.trim().length === 0) {
    errors.push(
      issue(`${at}.name`, 'EG_LINE_NAME', 'The item name is required.'),
    );
  }

  if (!isPositive(line.quantity)) {
    errors.push(
      issue(
        `${at}.quantity`,
        'EG_LINE_QTY',
        'The quantity must be greater than 0.',
      ),
    );
  }

  if (!isNonNegative(line.unit_price)) {
    errors.push(
      issue(
        `${at}.unit_price`,
        'EG_LINE_PRICE',
        'The unit price cannot be negative.',
      ),
    );
  }

  if (!isNonNegative(line.discount_amount || '0')) {
    errors.push(
      issue(
        `${at}.discount_amount`,
        'EG_LINE_DISCOUNT',
        'The discount cannot be negative.',
      ),
    );
  } else if (isPositive(line.quantity) && isNonNegative(line.unit_price)) {
    const gross = new Decimal(line.quantity).times(line.unit_price);

    if (new Decimal(line.discount_amount || '0').gt(gross)) {
      errors.push(
        issue(
          `${at}.discount_amount`,
          'EG_LINE_DISCOUNT',
          'The line discount is more than the line amount.',
        ),
      );
    }
  }

  if (line.tax_category === 'standard') {
    let rate: Decimal | null = null;

    try {
      rate = new Decimal(line.tax_rate || '0');
    } catch {
      rate = null;
    }

    if (rate === null || rate.lt(0) || rate.gt(100)) {
      errors.push(
        issue(
          `${at}.tax_rate`,
          'EG_TAX_RATE',
          'The VAT rate must be between 0 and 100.',
        ),
      );
    }
  }

  if (line.special_tax_amount && isPositive(line.special_tax_amount)) {
    errors.push(
      issue(
        `${at}.special_tax_amount`,
        'EG_SPECIAL_TAX',
        'A special tax on a line is not supported for ETA yet (no sale source fills it).',
      ),
    );
  }

  return errors;
}

function buyerIdentity(buyer: NeutralParty | null): {
  type: 'B' | 'P' | 'F';
  id: string | null;
} {
  if (!buyer) return { type: 'P', id: null };

  if (buyer.tax_number) return { type: 'B', id: buyer.tax_number };

  const ident = buyer.identification;

  if (!ident) return { type: 'P', id: null };

  const scheme = ident.scheme.toUpperCase();

  if (
    scheme === 'PASSPORT' ||
    scheme === 'PN' ||
    scheme === 'F' ||
    scheme === 'FOREIGN'
  ) {
    return { type: 'F', id: ident.value };
  }

  if (scheme === 'TN' || scheme === 'RIN')
    return { type: 'B', id: ident.value };

  return { type: 'P', id: ident.value };
}

export function validateEgInput(
  input: NeutralInvoice,
  cfg: EgConfig,
  kind: EgKind,
  seller: { rin: string | null; name: string | null },
  docType: EgDocType,
): SettingsIssue[] {
  const errors: SettingsIssue[] = [];
  const isNote = input.document_kind === 'credit_note' || docType !== 'I';

  if (!seller.rin) {
    errors.push(
      issue(
        'seller.tax_number',
        'EG_SELLER_RIN',
        'The issuer registration number is missing (restaurant profile or config.seller_rin).',
      ),
    );
  }

  if (!seller.name) {
    errors.push(
      issue(
        'seller.legal_name',
        'EG_SELLER_NAME',
        'The issuer registered name is missing.',
      ),
    );
  }

  for (const [key, value] of [
    ['activity_code', cfg.activity_code],
    ['issuer_governate', cfg.issuer_governate],
    ['issuer_region_city', cfg.issuer_region_city],
    ['issuer_street', cfg.issuer_street],
    ['issuer_building_number', cfg.issuer_building_number],
    ['default_item_code', cfg.default_item_code],
  ]) {
    if (!value)
      errors.push(
        issue(`config.${key}`, 'EG_CONFIG_MISSING', `${key} is required.`),
      );
  }

  if (input.currency_code !== 'EGP') {
    errors.push(
      issue(
        'currency_code',
        'EG_CURRENCY',
        `Currency ${input.currency_code} is not supported: ETA documents are issued in EGP.`,
      ),
    );
  }

  if (Number.isNaN(new Date(input.issue_datetime).getTime())) {
    errors.push(
      issue(
        'issue_datetime',
        'EG_DATE',
        'The issue date and time are invalid.',
      ),
    );
  }

  if (!input.local_number) {
    errors.push(
      issue('local_number', 'EG_ID', 'The document number is missing.'),
    );
  } else if (kind === 'receipt' && input.local_number.length > 50) {
    errors.push(
      issue(
        'local_number',
        'EG_ID',
        'A receipt number is at most 50 characters.',
      ),
    );
  }

  if (input.lines.length === 0) {
    errors.push(issue('lines', 'EG_NO_LINES', 'The document has no lines.'));
  }

  for (const line of input.lines) errors.push(...validateLine(line));

  if (isNote) {
    if (!input.reference) {
      errors.push(
        issue(
          'reference',
          'EG_REFERENCE_UUID',
          'A credit / debit note needs the original document.',
        ),
      );
    } else {
      const ref = input.reference.authority_reference;

      if (!ref) {
        errors.push(
          issue(
            'reference.authority_reference',
            'EG_REFERENCE_UUID',
            'The original document has no ETA uuid (it was not accepted by ETA).',
          ),
        );
      } else if (kind === 'receipt' && !isReceiptReference(ref)) {
        errors.push(
          issue(
            'reference.authority_reference',
            'EG_REFERENCE_KIND',
            'A return receipt must reference an e-receipt (64 character uuid), not an e-invoice.',
          ),
        );
      } else if (kind === 'invoice' && isReceiptReference(ref)) {
        errors.push(
          issue(
            'reference.authority_reference',
            'EG_REFERENCE_KIND',
            'A credit note must reference an e-invoice, not an e-receipt.',
          ),
        );
      }

      if (input.reference.reason.trim().length === 0) {
        errors.push(
          issue(
            'reference.reason',
            'EG_CREDIT_REASON',
            'The return reason is required.',
          ),
        );
      }
    }
  }

  if (kind === 'receipt') {
    if (!cfg.pos_serial) {
      errors.push(
        issue(
          'config.pos_serial',
          'EG_POS_SERIAL',
          'The POS serial number registered with ETA is required.',
        ),
      );
    }
  }

  errors.push(...validateBuyer(input, cfg, kind));

  return errors;
}

function validateBuyer(
  input: NeutralInvoice,
  cfg: EgConfig,
  kind: EgKind,
): SettingsIssue[] {
  const errors: SettingsIssue[] = [];
  const identity = buyerIdentity(input.buyer);
  const name = input.buyer?.legal_name?.trim() ?? '';
  const total = new Decimal(input.source_totals.total || '0');

  if (identity.type === 'B') {
    if (!identity.id)
      errors.push(
        issue(
          'buyer.tax_number',
          'EG_RECEIVER_ID',
          'The buyer registration number is missing.',
        ),
      );

    if (!name)
      errors.push(
        issue(
          'buyer.legal_name',
          'EG_RECEIVER_NAME',
          'The buyer name is required for a business buyer.',
        ),
      );

    if (kind === 'invoice') {
      const address = input.buyer?.address ?? null;

      if (
        !address?.line1 ||
        !address.city ||
        !(address.region_code ?? address.city)
      ) {
        errors.push(
          issue(
            'buyer.address',
            'EG_RECEIVER_ADDRESS',
            'A business buyer needs street, city and governate (e-invoice receiver address).',
          ),
        );
      }
    }
  } else if (identity.type === 'P' && total.gte(cfg.person_buyer_threshold)) {
    if (!identity.id || !name) {
      errors.push(
        issue(
          'buyer',
          'EG_BUYER_REQUIRED',
          `The buyer national id and name are required from a total of ${cfg.person_buyer_threshold} EGP.`,
        ),
      );
    }
  } else if (identity.type === 'F' && (!identity.id || !name)) {
    errors.push(
      issue(
        'buyer',
        'EG_BUYER_REQUIRED',
        'A foreign buyer needs an identification number and a name.',
      ),
    );
  }

  return errors;
}

/* ------------------------------ building ------------------------------ */

/* the invoice issuer address has branchID; the branchAddress of a receipt does not [OFF: Receipt v1.2] */
function issuerAddress(cfg: EgConfig, withBranchId: boolean): EgObject {
  const address: EgObject = {
    country: 'EG',
    governate: cfg.issuer_governate,
    regionCity: cfg.issuer_region_city,
    street: cfg.issuer_street,
    buildingNumber: cfg.issuer_building_number,
  };

  if (cfg.issuer_postal_code) address.postalCode = cfg.issuer_postal_code;

  return withBranchId ? { branchID: cfg.branch_id, ...address } : address;
}

function receiverOf(input: NeutralInvoice): EgObject {
  const identity = buyerIdentity(input.buyer);
  const buyer = input.buyer;
  const receiver: EgObject = { type: identity.type };

  if (identity.id) receiver.id = identity.id;

  if (buyer?.legal_name && buyer.legal_name.trim().length > 0)
    receiver.name = buyer.legal_name.trim();

  if (identity.type === 'B' && buyer?.address) {
    const address = buyer.address;
    const body: EgObject = {
      country: address.country_code || 'EG',
      governate: address.region_code ?? address.city ?? '',
      regionCity: address.city ?? '',
      street: address.line1 ?? '',
      buildingNumber: address.building_number ?? '0',
    };

    if (address.postal_code) body.postalCode = address.postal_code;

    receiver.address = body;
  }

  return receiver;
}

function taxableItem(line: EgLineCalc, taxDp: number): EgObject {
  return {
    taxType: line.tax.tax_type,
    amount: toNumber(line.tax.amount, taxDp),
    subType: line.tax.sub_type,
    rate: toNumber(line.tax.rate, EG_MONEY_DP),
  };
}

function description(line: NeutralLine): string {
  return line.name.trim().slice(0, 500);
}

function taxTotalsJson(totals: EgTotals): EgJson[] {
  return totals.tax_totals.map((t) => ({
    taxType: t.tax_type,
    amount: toNumber(t.amount, EG_MONEY_DP),
  }));
}

export interface EgInvoiceModel {
  document: EgObject;
  totals: EgTotals;
}

export function buildEgInvoiceJson(
  input: NeutralInvoice,
  cfg: EgConfig,
  seller: EgSeller,
  docType: EgDocType,
): EgInvoiceModel {
  const calcs = input.lines.map((line) =>
    calcEgLine(line, cfg.tax, EG_MONEY_DP),
  );
  const totals = calcEgTotals(calcs);
  const lines: EgJson[] = input.lines.map((line, index) => {
    const calc = calcs[index];
    const body: EgObject = {
      description: description(line),
      itemType: cfg.default_item_type,
      itemCode: cfg.default_item_code,
      unitType: unitTypeOf(line.unit_code),
      quantity: toNumber(calc.quantity),
      internalCode: String(line.line_no),
      salesTotal: toNumber(calc.sales_total),
      total: toNumber(calc.total),
      valueDifference: 0,
      totalTaxableFees: 0,
      netTotal: toNumber(calc.net_total),
      itemsDiscount: 0,
      unitValue: { currencySold: 'EGP', amountEGP: toNumber(calc.unit_price) },
    };

    if (calc.discount.gt(0))
      body.discount = { amount: toNumber(calc.discount) };

    body.taxableItems = [taxableItem(calc, EG_MONEY_DP)];

    return body;
  });
  const document: EgObject = {
    issuer: {
      address: issuerAddress(cfg, true),
      type: 'B',
      id: seller.rin,
      name: seller.name,
    },
    receiver: receiverOf(input),
    documentType: docType,
    documentTypeVersion: EG_INVOICE_VERSION,
    dateTimeIssued: etaDateTime(input.issue_datetime),
    taxpayerActivityCode: cfg.activity_code,
    internalID: input.local_number,
  };

  if (docType !== 'I' && input.reference?.authority_reference) {
    document.references = [input.reference.authority_reference];
  }

  document.invoiceLines = lines;
  document.totalDiscountAmount = toNumber(totals.discount_total);
  document.totalSalesAmount = toNumber(totals.sales_total);
  document.netAmount = toNumber(totals.net_total);
  document.taxTotals = taxTotalsJson(totals);
  document.totalAmount = toNumber(totals.total);
  document.extraDiscountAmount = 0;
  document.totalItemsDiscountAmount = 0;

  return { document, totals };
}

export interface EgReceiptModel {
  receipt: EgObject;
  uuid: string;
  totals: EgTotals;
}

export function buildEgReceiptJson(
  input: NeutralInvoice,
  cfg: EgConfig,
  seller: EgSeller,
  previousUuid: string,
): EgReceiptModel {
  const isReturn = input.document_kind === 'credit_note';
  const calcs = input.lines.map((line) =>
    calcEgLine(line, cfg.tax, EG_RECEIPT_TAX_DP),
  );
  const totals = calcEgTotals(calcs);
  const items: EgJson[] = input.lines.map((line, index) => {
    const calc = calcs[index];
    const body: EgObject = {
      internalCode: String(line.line_no),
      description: description(line),
      itemType: cfg.default_item_type,
      itemCode: cfg.default_item_code,
      unitType: unitTypeOf(line.unit_code),
      quantity: toNumber(calc.quantity),
      unitPrice: toNumber(calc.unit_price),
      netSale: toNumber(calc.net_total),
      totalSale: toNumber(calc.sales_total),
      total: toNumber(calc.total),
    };

    if (calc.discount.gt(0)) {
      body.commercialDiscountData = [
        { amount: toNumber(calc.discount), description: 'Discount' },
      ];
    }

    body.taxableItems = [taxableItem(calc, EG_RECEIPT_TAX_DP)];

    return body;
  });
  const header: EgObject = {
    dateTimeIssued: etaDateTime(input.issue_datetime),
    receiptNumber: input.local_number,
    uuid: '',
    previousUUID: previousUuid,
  };

  if (isReturn && input.reference?.authority_reference) {
    header.referenceUUID = receiptUuidOfReference(
      input.reference.authority_reference,
    );
  }

  header.currency = 'EGP';
  header.orderdeliveryMode = cfg.order_delivery_mode;

  const identity = buyerIdentity(input.buyer);
  const buyer: EgObject = { type: identity.type };

  if (identity.id) buyer.id = identity.id;

  if (input.buyer?.legal_name && input.buyer.legal_name.trim().length > 0) {
    buyer.name = input.buyer.legal_name.trim();
  }

  if (input.buyer?.phone) buyer.mobileNumber = input.buyer.phone.slice(0, 30);

  const receipt: EgObject = {
    header,
    documentType: {
      receiptType: isReturn ? EG_RECEIPT_TYPE_RETURN : EG_RECEIPT_TYPE_SALE,
      typeVersion: EG_RECEIPT_VERSION,
    },
    seller: {
      rin: seller.rin,
      companyTradeName: seller.name,
      branchCode: cfg.branch_id,
      branchAddress: issuerAddress(cfg, false),
      deviceSerialNumber: cfg.pos_serial,
      activityCode: cfg.activity_code,
    },
    buyer,
    itemData: items,
    totalSales: toNumber(totals.sales_total),
  };

  if (totals.discount_total.gt(0)) {
    receipt.totalCommercialDiscount = toNumber(totals.discount_total);
  }

  receipt.netAmount = toNumber(totals.net_total);
  receipt.totalAmount = toNumber(totals.total);
  receipt.taxTotals = taxTotalsJson(totals);
  receipt.paymentMethod = paymentCodeOf(input.payment_method);

  const uuid = receiptUuid(receipt);

  header.uuid = uuid;

  return { receipt, uuid, totals };
}

/*
 * QR of a receipt [OFF: Receipt Issuance FAQ]:
 *   {portal}/receipts/search/{UUID}/share/{issue time, UTC, yyyy-MM-ddTHH:mmZ}#Total:{total},IssuerRIN:{rin}
 */
export function receiptQrUrl(
  portal: string,
  uuid: string,
  issuedIso: string,
  total: Decimal.Value,
  rin: string,
): string {
  const when = `${new Date(issuedIso).toISOString().slice(0, 16)}Z`;

  return `${portal}/receipts/search/${uuid}/share/${when}#Total:${new Decimal(total).toFixed(3)},IssuerRIN:${rin}`;
}

/* QR of an e-invoice [KNOW, not in the SDK pages read]: the portal share link built from the uuid and the longId ETA returns */
export function invoiceShareUrl(
  portal: string,
  uuid: string,
  longId: string,
): string {
  return `${portal}/documents/${uuid}/share/${longId}`;
}

/* ------------------------------ entry point ------------------------------ */

export interface BuildEgOptions {
  /* D builds a debit note (the core has no debit note kind yet) */
  doc_type?: EgDocType;
}

export function buildEgyptDocument(
  input: NeutralInvoice,
  settings: AdapterSettings,
  options: BuildEgOptions = {},
): BuiltDocument {
  const cfg = parseEgConfig(settings.config);
  const kind = resolveEgKind(input, cfg);
  const docType: EgDocType =
    options.doc_type ?? (input.document_kind === 'credit_note' ? 'C' : 'I');
  const found = resolveSeller(input, cfg);
  const errors = validateEgInput(input, cfg, kind, found, docType);

  if (errors.length > 0 || !found.rin || !found.name) {
    throw new UnprocessableEntityException({
      code: ERR.VALIDATION_FAILED,
      message: `ETA validation failed: ${errors.map((e) => e.message).join(' ')}`,
      errors,
    });
  }

  const seller: EgSeller = { rin: found.rin, name: found.name };
  const previous =
    input.previous_hash && input.previous_hash !== EG_CHAIN_SEED
      ? input.previous_hash
      : '';

  if (kind === 'receipt') {
    const model = buildEgReceiptJson(input, cfg, seller, previous);
    const urls = egUrls(cfg, settings.environment);
    const issued = new Date(input.issue_datetime);

    return {
      format: 'json',
      content: JSON.stringify(model.receipt),
      content_type: 'application/json',
      totals: {
        net: amountText(model.totals.net_total),
        tax: amountText(model.totals.tax_total),
        total: amountText(model.totals.total),
      },
      /* the next receipt of the POS points at this uuid */
      document_hash: model.uuid,
      deadline_at: new Date(
        issued.getTime() + EG_RECEIPT_DEADLINE_HOURS * 3600 * 1000,
      ).toISOString(),
      qr_payload: receiptQrUrl(
        urls.portal,
        model.uuid,
        input.issue_datetime,
        model.totals.total,
        seller.rin,
      ),
      qr_is_final: true,
    };
  }

  const model = buildEgInvoiceJson(input, cfg, seller, docType);

  return {
    format: 'json',
    content: JSON.stringify(model.document),
    content_type: 'application/json',
    totals: {
      net: amountText(model.totals.net_total),
      tax: amountText(model.totals.tax_total),
      total: amountText(model.totals.total),
    },
    /* e-invoices are not part of the receipt chain: the chain value passes through unchanged */
    document_hash:
      input.previous_hash && input.previous_hash.length > 0
        ? input.previous_hash
        : EG_CHAIN_SEED,
  };
}
