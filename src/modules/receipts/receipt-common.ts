import Decimal from 'decimal.js';

import type { PrintBranding } from '../reports-registry/print/report-print.types';

import { receiptLabels } from './receipt-labels';
import type { ReceiptLabels } from './receipt-labels';
import {
  currencyDecimals,
  currencyLabel,
  dec,
  fmt,
  fmtQty,
  rateLabel,
} from './receipt-money';
import type {
  ReceiptDocType,
  ReceiptInfoRow,
  ReceiptLang,
  ReceiptModel,
  ReceiptRow,
  ReceiptSettings,
} from './receipt.types';

export interface BuildContext {
  lang: ReceiptLang;
  settings: ReceiptSettings;
  branding: PrintBranding;
  printedByName: string;
  printedAt: Date;
  copyNo: number;
  labels: ReceiptLabels;
}

function dateFormatter(
  lang: ReceiptLang,
  timeZone: string,
  withTime: boolean,
): Intl.DateTimeFormat {
  /* Latin digits in Arabic text, like the owner's reference ("11 نوفمبر 2026، 14:10") */
  const locale = lang === 'ar' ? 'ar-u-nu-latn' : 'en-GB';
  const base: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone,
  };

  try {
    return new Intl.DateTimeFormat(
      locale,
      withTime
        ? { ...base, hour: '2-digit', minute: '2-digit', hour12: false }
        : base,
    );
  } catch {
    return new Intl.DateTimeFormat(
      'en-GB',
      withTime
        ? { ...base, hour: '2-digit', minute: '2-digit', hour12: false }
        : base,
    );
  }
}

export function formatDateTime(
  value: Date | string,
  timeZone: string,
  lang: ReceiptLang,
): string {
  const d = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(d.getTime())) return String(value);

  return dateFormatter(lang, timeZone, true).format(d);
}

/* a calendar date (yyyy-mm-dd or a Date from pg) printed without a time zone shift */
export function formatDate(
  value: Date | string | null,
  lang: ReceiptLang,
): string {
  if (value === null) return '';

  const text =
    value instanceof Date
      ? value.toISOString().slice(0, 10)
      : value.slice(0, 10);
  const d = new Date(`${text}T12:00:00Z`);

  if (Number.isNaN(d.getTime())) return text;

  return dateFormatter(lang, 'UTC', false).format(d);
}

export function makeContext(input: {
  lang: ReceiptLang;
  settings: ReceiptSettings;
  branding: PrintBranding;
  printedByName: string;
  copyNo: number;
}): BuildContext {
  return {
    lang: input.lang,
    settings: input.settings,
    branding: input.branding,
    printedByName: input.printedByName,
    printedAt: new Date(),
    copyNo: input.copyNo,
    labels: receiptLabels(input.lang),
  };
}

/* an empty model with the header, the footer and the captions of the language */
export function baseModel(
  ctx: BuildContext,
  docType: ReceiptDocType,
  docId: string,
  docNo: string,
  currencyCode: string,
  options: { customerFacing: boolean; branchName: string | null },
): ReceiptModel {
  const { labels, settings, branding } = ctx;
  const footer: string[] = [];

  if (options.customerFacing) {
    footer.push(
      ctx.lang === 'ar' ? settings.thanks_text_ar : settings.thanks_text_en,
    );
  }

  if (settings.footer_note) footer.push(settings.footer_note);

  return {
    doc_type: docType,
    doc_id: docId,
    doc_no: docNo,
    lang: ctx.lang,
    title: labels.titles[docType],
    header: {
      company_name: branding.org_name,
      tax_number: settings.show_tax_number ? branding.tax_number : null,
      address: branding.address,
      phone: branding.phone,
      branch_name: settings.show_branch_name ? options.branchName : null,
      logo_data_uri: branding.logo_data_uri,
    },
    info: [],
    columns: labels.columns,
    lines: [],
    totals: [],
    payments: [],
    currency_label: currencyLabel(currencyCode, ctx.lang),
    decimals: currencyDecimals(currencyCode),
    qr: null,
    qr_caption: labels.qr_caption,
    labels: {
      special_line: labels.special_line,
      discount_line: labels.discount_line,
      tax_number: labels.tax_number,
    },
    copy_no: ctx.copyNo,
    copy_label: labels.copy,
    footer,
    ribbon: null,
    legacy_snapshot: false,
  };
}

export function infoRow(
  label: string,
  value: string | null | undefined,
  ltr = false,
): ReceiptInfoRow[] {
  return value === null || value === undefined || value === ''
    ? []
    : [{ label, value, ltr }];
}

export interface SalesFigures {
  /* sum of the printed line totals (net of the lines after discounts) */
  net: Decimal.Value;
  discount: Decimal.Value;
  service_charge: Decimal.Value;
  special_tax: Decimal.Value;
  /* what the sales tax was calculated on; null when the document did not freeze it */
  taxable: Decimal.Value | null;
  /* sales tax per rate (percent) */
  tax_rows: { rate: Decimal.Value; amount: Decimal.Value }[];
  grand_total: Decimal.Value;
  /* the label of the last row (المطلوب / المرتجع) */
  grand_label: string;
  items_qty: Decimal.Value;
}

/*
 * The totals block of a sales document, in the order of the reference:
 * quantity, [discount], net, [service charge], [special tax], taxable amount,
 * sales tax per rate, [rounding], total due. Every figure is printed at the
 * decimals of the currency and the rounding row is what is left, so the
 * printed rows always add up to the printed total.
 */
export function salesTotalRows(
  f: SalesFigures,
  decimals: number,
  labels: ReceiptLabels,
): ReceiptRow[] {
  const p = (v: Decimal.Value): Decimal => dec(fmt(v, decimals));
  const rows: ReceiptRow[] = [];
  const net = p(f.net);
  const service = p(f.service_charge);
  const special = p(f.special_tax);
  const grand = p(f.grand_total);
  const taxes = f.tax_rows.map((t) => ({ rate: t.rate, amount: p(t.amount) }));
  const taxSum = taxes.reduce((s, t) => s.plus(t.amount), new Decimal(0));

  rows.push({
    key: 'items_qty',
    label: labels.items_qty,
    value: fmtQty(f.items_qty),
    kind: 'quantity',
  });

  if (dec(f.discount).gt(0)) {
    rows.push({
      key: 'discount',
      label: labels.discount,
      value: fmt(f.discount, decimals),
      kind: 'money',
    });
  }

  rows.push({
    key: 'net',
    label: labels.net,
    value: net.toFixed(decimals),
    kind: 'money',
  });

  if (service.gt(0)) {
    rows.push({
      key: 'service_charge',
      label: labels.service_charge,
      value: service.toFixed(decimals),
      kind: 'money',
    });
  }

  if (special.gt(0)) {
    rows.push({
      key: 'special_tax',
      label: labels.special_tax,
      value: special.toFixed(decimals),
      kind: 'money',
    });
  }

  if (f.taxable !== null && (special.gt(0) || taxSum.gt(0))) {
    rows.push({
      key: 'taxable',
      label: labels.taxable,
      value: fmt(f.taxable, decimals),
      kind: 'money',
    });
  }

  for (const t of taxes) {
    if (t.amount.isZero() && dec(t.rate).isZero()) continue;

    rows.push({
      key: 'sales_tax',
      label: `${labels.sales_tax} ${rateLabel(t.rate)}%`,
      value: t.amount.toFixed(decimals),
      kind: 'money',
    });
  }

  const rounding = grand.minus(net).minus(service).minus(special).minus(taxSum);

  if (!rounding.isZero()) {
    rows.push({
      key: 'rounding',
      label: labels.rounding,
      value: rounding.toFixed(decimals),
      kind: 'money',
    });
  }

  rows.push({
    key: 'grand_total',
    label: f.grand_label,
    value: grand.toFixed(decimals),
    kind: 'strong',
  });

  return rows;
}

/* sums the sales tax of a calculation breakdown by rate (entries of tax_type 'sales_tax') */
export function taxRowsFromBreakdown(
  breakdown: unknown,
  headerSalesTax: Decimal.Value | null,
): { rate: Decimal.Value; amount: Decimal.Value }[] {
  const entries = Array.isArray(breakdown)
    ? (breakdown as Record<string, unknown>[])
    : [];
  const byRate = new Map<string, Decimal>();

  for (const e of entries) {
    if (e.tax_type !== 'sales_tax') continue;

    const key = dec(e.rate as string | undefined).toFixed(4);

    byRate.set(
      key,
      (byRate.get(key) ?? new Decimal(0)).plus(
        dec(e.amount as string | undefined),
      ),
    );
  }

  const rates = [...byRate.entries()].sort((a, b) =>
    dec(b[0]).comparedTo(a[0]),
  );

  /* one rate: the stored header figure is the final one (the breakdown is the raw 4-decimal sum) */
  if (rates.length === 1 && headerSalesTax !== null)
    return [{ rate: rates[0][0], amount: headerSalesTax }];

  if (
    rates.length === 0 &&
    headerSalesTax !== null &&
    dec(headerSalesTax).gt(0)
  ) {
    return [{ rate: '0', amount: headerSalesTax }];
  }

  return rates.map(([rate, amount]) => ({ rate, amount }));
}

/* the payment rows: "paid in cash", change, tips */
export function paymentRows(
  payments: {
    method: string;
    amount: Decimal.Value;
    tendered?: Decimal.Value | null;
    change?: Decimal.Value | null;
    tip?: Decimal.Value | null;
  }[],
  decimals: number,
  labels: ReceiptLabels,
): ReceiptRow[] {
  const rows: ReceiptRow[] = [];

  for (const p of payments) {
    const name = labels.methods[p.method] ?? p.method;

    rows.push({
      key: `paid_${p.method}`,
      label: `${labels.paid_by} ${name}`,
      value: fmt(p.amount, decimals),
      kind: 'money',
    });

    if (p.method === 'cash' && dec(p.change).gt(0)) {
      rows.push({
        key: 'tendered',
        label: labels.tendered,
        value: fmt(p.tendered, decimals),
        kind: 'money',
      });
      rows.push({
        key: 'change',
        label: labels.change,
        value: fmt(p.change, decimals),
        kind: 'money',
      });
    }

    if (dec(p.tip).gt(0)) {
      rows.push({
        key: 'tip',
        label: labels.tips,
        value: fmt(p.tip, decimals),
        kind: 'money',
      });
    }
  }

  return rows;
}
