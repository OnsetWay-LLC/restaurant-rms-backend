import { UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';

import { ERR } from '../../einvoicing.constants';
import type {
  BuiltDocument,
  NeutralInvoice,
  NeutralLine,
  NeutralTaxCategory,
  SettingsIssue,
} from '../adapter.types';

import { calcJoInvoice, calcJoLine, formatAmount } from './jo-calc';
import type { JoCategory } from './jo-calc';
import { renderInvoiceXml } from './jo-xml';
import type { JoBuyer, JoModel, JoModelLine, JoVariant } from './jo-xml';

/*
 * NeutralInvoice -> JoFotara UBL 2.1 XML.
 * Code lists come from the technical guide (appendix pages 2-3, code tables
 * of the buyer and tax sections).
 */

export type JoScope = 'local' | 'export' | 'development';

export interface JoConfig {
  taxpayer_type: JoVariant;
  invoice_scope: JoScope;
  activity_number: string;
  seller_name: string | null;
  seller_tax_number: string | null;
  base_url: string | null;
  timeout_ms: number;
  mock: boolean;
  mock_reject: boolean;
  /* a cash invoice above this amount needs the buyer name (guide page 14) */
  buyer_required_threshold: string;
}

export const JO_TAXPAYER_TYPES: readonly JoVariant[] = [
  'income',
  'general_sales',
  'special_sales',
];
export const JO_SCOPES: readonly JoScope[] = ['local', 'export', 'development'];

/* general sales tax percentages the system accepts (guide page 41) */
export const JO_TAX_PERCENTS: readonly string[] = [
  '1',
  '2',
  '3',
  '4',
  '5',
  '7',
  '8',
  '10',
  '16',
];

/* buyer identification schemes: national id, personal (passport) no., tax no. */
export const JO_BUYER_SCHEMES: readonly string[] = ['NIN', 'PN', 'TN'];

/* governorate codes (CountrySubentityCode) */
export const JO_REGIONS: readonly string[] = [
  'JO-BA',
  'JO-MN',
  'JO-MD',
  'JO-MA',
  'JO-KA',
  'JO-JA',
  'JO-IR',
  'JO-AZ',
  'JO-AT',
  'JO-AQ',
  'JO-AM',
  'JO-AJ',
];

/* appendix page 3, plus the local currency */
export const JO_CURRENCIES: readonly string[] = [
  'JOD',
  'USD',
  'EUR',
  'SAR',
  'AED',
  'OMR',
  'GBP',
  'QAR',
  'KWD',
  'BHD',
  'AUD',
  'CAD',
  'JPY',
  'CHF',
  'TRY',
  'SYP',
  'EGP',
];

const SCOPE_DIGIT: Record<JoScope, string> = {
  local: '0',
  export: '1',
  development: '2',
};
const TAXPAYER_DIGIT: Record<JoVariant, string> = {
  income: '1',
  general_sales: '2',
  special_sales: '3',
};
const CATEGORY_CODE: Record<NeutralTaxCategory, JoCategory> = {
  standard: 'S',
  exempt: 'Z',
  zero_rated: 'O',
};

function pickString(
  config: Record<string, unknown>,
  key: string,
): string | null {
  const value = config[key];

  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number') return String(value);

  return null;
}

function pickBool(config: Record<string, unknown>, key: string): boolean {
  const value = config[key];

  return value === true || value === 'true';
}

export function parseJoConfig(config: Record<string, unknown>): JoConfig {
  const type = pickString(config, 'taxpayer_type');
  const scope = pickString(config, 'invoice_scope');
  const timeout = Number(config.timeout_ms);

  return {
    taxpayer_type: JO_TAXPAYER_TYPES.find((t) => t === type) ?? 'general_sales',
    invoice_scope: JO_SCOPES.find((s) => s === scope) ?? 'local',
    activity_number: pickString(config, 'activity_number') ?? '',
    seller_name: pickString(config, 'seller_name'),
    seller_tax_number: pickString(config, 'seller_tax_number'),
    base_url: pickString(config, 'base_url'),
    timeout_ms: Number.isFinite(timeout) && timeout >= 1000 ? timeout : 20000,
    mock: pickBool(config, 'mock'),
    mock_reject: pickBool(config, 'mock_reject'),
    buyer_required_threshold:
      pickString(config, 'buyer_required_threshold') ?? '10000',
  };
}

/* "012": scope + payment (1 cash, 2 receivable) + taxpayer type */
export function jordanTypeCode(
  cfg: JoConfig,
  payment: NeutralInvoice['payment_method'],
): string {
  const pay = payment === 'credit' ? '2' : '1';

  return `${SCOPE_DIGIT[cfg.invoice_scope]}${pay}${TAXPAYER_DIGIT[cfg.taxpayer_type]}`;
}

/* ---------------------------- validation ---------------------------- */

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

export function validateJoInvoice(
  input: NeutralInvoice,
  cfg: JoConfig,
  sellerTaxNumber: string | null,
  sellerName: string | null,
): SettingsIssue[] {
  const errors: SettingsIssue[] = [];
  const isCredit = input.document_kind === 'credit_note';

  if (!sellerTaxNumber) {
    errors.push(
      issue(
        'seller.tax_number',
        'JO_SELLER_TAX_NUMBER',
        'The seller tax number is missing (restaurant profile or config.seller_tax_number).',
      ),
    );
  }

  if (!sellerName) {
    errors.push(
      issue(
        'seller.legal_name',
        'JO_SELLER_NAME',
        'The seller registered name is missing.',
      ),
    );
  }

  if (!cfg.activity_number) {
    errors.push(
      issue(
        'config.activity_number',
        'JO_ACTIVITY_NUMBER',
        'The income source (activity) sequence number is missing.',
      ),
    );
  }

  if (cfg.taxpayer_type === 'income' && cfg.invoice_scope === 'development') {
    errors.push(
      issue(
        'config.invoice_scope',
        'JO_SCOPE_INVALID',
        'An income invoice cannot be a development area invoice.',
      ),
    );
  }

  if (!JO_CURRENCIES.includes(input.currency_code)) {
    errors.push(
      issue(
        'currency_code',
        'JO_CURRENCY',
        `Currency ${input.currency_code} is not in the JoFotara currency list.`,
      ),
    );
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.issue_date)) {
    errors.push(
      issue('issue_date', 'JO_DATE', 'The issue date must be yyyy-mm-dd.'),
    );
  }

  if (!input.local_number) {
    errors.push(
      issue('local_number', 'JO_ID', 'The invoice number is missing.'),
    );
  }

  if (input.icv === null || input.icv < 1) {
    errors.push(
      issue('icv', 'JO_ICV', 'The invoice counter (ICV) is missing.'),
    );
  }

  if (input.lines.length === 0) {
    errors.push(issue('lines', 'JO_NO_LINES', 'The invoice has no lines.'));
  }

  for (const line of input.lines) {
    errors.push(...validateJoLine(line, cfg));
  }

  if (isCredit) {
    if (!input.reference) {
      errors.push(
        issue(
          'reference',
          'JO_CREDIT_REFERENCE',
          'A credit note needs the original invoice (number, UUID and total).',
        ),
      );
    } else if (input.reference.reason.trim().length === 0) {
      errors.push(
        issue(
          'reference.reason',
          'JO_CREDIT_REASON',
          'The return reason is required.',
        ),
      );
    }
  } else {
    errors.push(...validateJoBuyer(input, cfg));
  }

  return errors;
}

function validateJoLine(line: NeutralLine, cfg: JoConfig): SettingsIssue[] {
  const errors: SettingsIssue[] = [];
  const at = `lines[${line.line_no}]`;

  if (line.name.trim().length === 0) {
    errors.push(
      issue(`${at}.name`, 'JO_LINE_NAME', 'The item name is required.'),
    );
  }

  if (!isPositive(line.quantity)) {
    errors.push(
      issue(`${at}.quantity`, 'JO_LINE_QTY', 'The quantity must be positive.'),
    );
  }

  if (!isNonNegative(line.unit_price)) {
    errors.push(
      issue(
        `${at}.unit_price`,
        'JO_LINE_PRICE',
        'The unit price cannot be negative.',
      ),
    );
  }

  if (!isNonNegative(line.discount_amount)) {
    errors.push(
      issue(
        `${at}.discount_amount`,
        'JO_LINE_DISCOUNT',
        'The discount cannot be negative.',
      ),
    );
  } else if (isNonNegative(line.unit_price) && isPositive(line.quantity)) {
    const gross = new Decimal(line.quantity).times(line.unit_price);

    if (new Decimal(line.discount_amount).gt(gross)) {
      errors.push(
        issue(
          `${at}.discount_amount`,
          'JO_LINE_DISCOUNT',
          'The line discount is more than the line amount.',
        ),
      );
    }
  }

  const percent = new Decimal(line.tax_rate || '0');

  if (cfg.taxpayer_type === 'income') {
    if (line.tax_category === 'standard' && percent.gt(0)) {
      errors.push(
        issue(
          `${at}.tax_rate`,
          'JO_TAX_NOT_ALLOWED',
          'An income-tax taxpayer cannot charge sales tax on an invoice.',
        ),
      );
    }
  } else if (line.tax_category === 'standard') {
    if (!JO_TAX_PERCENTS.includes(percent.toFixed(0)) || !percent.isInteger()) {
      errors.push(
        issue(
          `${at}.tax_rate`,
          'JO_TAX_PERCENT',
          `Sales tax ${percent.toString()}% is not one of 1, 2, 3, 4, 5, 7, 8, 10, 16.`,
        ),
      );
    }
  } else if (!percent.isZero()) {
    errors.push(
      issue(
        `${at}.tax_rate`,
        'JO_TAX_PERCENT',
        'An exempt or zero-rated line must have a 0% rate.',
      ),
    );
  }

  if (
    new Decimal(line.special_tax_amount || '0').gt(0) &&
    cfg.taxpayer_type !== 'special_sales'
  ) {
    errors.push(
      issue(
        `${at}.special_tax_amount`,
        'JO_SPECIAL_TAX',
        'A special tax needs taxpayer_type = special_sales.',
      ),
    );
  }

  return errors;
}

function validateJoBuyer(
  input: NeutralInvoice,
  cfg: JoConfig,
): SettingsIssue[] {
  const errors: SettingsIssue[] = [];
  const buyer = input.buyer;
  const total = new Decimal(input.source_totals.total || '0');
  const needsName =
    input.payment_method === 'credit' || total.gt(cfg.buyer_required_threshold);

  if (needsName && !(buyer?.legal_name && buyer.legal_name.trim().length > 0)) {
    errors.push(
      issue(
        'buyer.legal_name',
        'JO_BUYER_NAME',
        'The buyer name is required for a credit (receivable) invoice or a cash invoice above 10,000.',
      ),
    );
  }

  if (buyer?.identification) {
    if (!JO_BUYER_SCHEMES.includes(buyer.identification.scheme)) {
      errors.push(
        issue(
          'buyer.identification.scheme',
          'JO_BUYER_SCHEME',
          'The buyer id type must be NIN, PN or TN.',
        ),
      );
    }

    if (buyer.identification.value.trim().length === 0) {
      errors.push(
        issue(
          'buyer.identification.value',
          'JO_BUYER_ID',
          'The buyer id number is empty.',
        ),
      );
    }
  }

  return errors;
}

/* ------------------------------ building ------------------------------ */

function toBuyer(input: NeutralInvoice): JoBuyer | null {
  const buyer = input.buyer;

  if (!buyer) return null;

  const region = buyer.address?.region_code ?? null;

  return {
    name: buyer.legal_name,
    identification: buyer.identification,
    tax_number: buyer.tax_number,
    postal_code: buyer.address?.postal_code ?? null,
    region_code: region && JO_REGIONS.includes(region) ? region : null,
    phone: buyer.phone,
  };
}

export function toJoModel(
  input: NeutralInvoice,
  cfg: JoConfig,
  sellerTaxNumber: string,
  sellerName: string,
): JoModel {
  const variant = cfg.taxpayer_type;
  const taxed = variant !== 'income';
  const isCredit = input.document_kind === 'credit_note';
  const lines: JoModelLine[] = input.lines.map((line) => {
    const category = CATEGORY_CODE[line.tax_category];
    const percent = category === 'S' ? line.tax_rate : '0';

    return {
      no: line.line_no,
      name: line.name,
      unit_code: line.unit_code,
      calc: calcJoLine({
        quantity: line.quantity,
        unit_price: line.unit_price,
        discount: line.discount_amount,
        percent: taxed ? percent : '0',
        category,
        special_tax: line.special_tax_amount || '0',
        taxed,
      }),
    };
  });
  const totals = calcJoInvoice(lines.map((l) => l.calc));

  return {
    variant,
    is_credit: isCredit,
    id: input.local_number,
    uuid: input.uuid,
    issue_date: input.issue_date,
    type_code_name: jordanTypeCode(cfg, input.payment_method),
    note: input.notes,
    currency: input.currency_code,
    currency_attr: input.currency_code === 'JOD' ? 'JO' : input.currency_code,
    icv: input.icv ?? 0,
    seller_tax_number: sellerTaxNumber,
    seller_name: sellerName,
    activity_number: cfg.activity_number,
    buyer: toBuyer(input),
    reference: input.reference
      ? {
          id: input.reference.local_number,
          uuid: input.reference.uuid,
          total: formatAmount(input.reference.total_amount),
        }
      : null,
    credit_reason: input.reference?.reason ?? null,
    lines,
    totals,
  };
}

export function buildJordanDocument(
  input: NeutralInvoice,
  config: Record<string, unknown>,
): BuiltDocument {
  const cfg = parseJoConfig(config);
  const sellerTax = cfg.seller_tax_number ?? input.seller.tax_number;
  const sellerName = cfg.seller_name ?? input.seller.legal_name;
  const errors = validateJoInvoice(input, cfg, sellerTax, sellerName);

  if (errors.length > 0 || !sellerTax || !sellerName) {
    throw new UnprocessableEntityException({
      code: ERR.VALIDATION_FAILED,
      message: `JoFotara validation failed: ${errors.map((e) => e.message).join(' ')}`,
      errors,
    });
  }

  const model = toJoModel(input, cfg, sellerTax, sellerName);
  const xml = renderInvoiceXml(model);

  return {
    format: 'xml',
    content: xml,
    content_type: 'application/xml',
    totals: {
      net: formatAmount(
        model.totals.tax_exclusive.minus(model.totals.allowance_total),
      ),
      tax: formatAmount(
        model.totals.tax_total.plus(model.totals.special_tax_total),
      ),
      total: formatAmount(model.totals.payable),
    },
  };
}
