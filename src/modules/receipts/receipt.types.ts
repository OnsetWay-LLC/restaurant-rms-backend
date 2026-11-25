/*
 * X5 - the ONE print model of every customer-facing financial document
 * (POS invoice / refund, sales invoice / credit note / receipt, and the
 * purchasing documents). The builders (one per source module) fill it from
 * the figures the document FROZE when it was issued (POS snapshot, SAL
 * lines, tax_calculation_log); the renderer only formats them, it never
 * calculates a tax. Money is a string with 4 decimals; the renderer prints
 * `decimals` places (3 for JOD).
 */
export type ReceiptPaper = '72mm' | 'a4';
export type ReceiptFormat = 'html' | 'pdf' | 'json';
export type ReceiptLang = 'ar' | 'en';

export const RECEIPT_DOC_TYPES = [
  'pos_invoice',
  'pos_refund',
  'sal_invoice',
  'sal_credit_note',
  'sal_receipt',
  'pur_request',
  'pur_order',
  'pur_receipt',
  'pur_invoice',
  'pur_return',
] as const;
export type ReceiptDocType = (typeof RECEIPT_DOC_TYPES)[number];

export interface ReceiptLineSpecial {
  /* quantity x per unit = amount; per_unit is null for a percentage tax (only the amount is printed) */
  quantity: string;
  per_unit: string | null;
  amount: string;
}

export interface ReceiptLine {
  name: string;
  /* modifiers, notes: small lines under the item */
  details: string[];
  quantity: string;
  /* unit price shown (null = no price column value, e.g. a purchase request) */
  unit_price: string | null;
  /* discount of the line, printed as a small line when > 0 */
  discount: string | null;
  /* net of the line after the discount (what the "total" column shows); null for a purchase request */
  line_total: string | null;
  special: ReceiptLineSpecial | null;
}

export type ReceiptRowKind = 'plain' | 'quantity' | 'money' | 'strong';

export interface ReceiptRow {
  /* stable key for tests / the frontend: items_qty, net, special_tax, taxable, sales_tax, grand_total ... */
  key: string;
  label: string;
  value: string;
  kind: ReceiptRowKind;
}

export interface ReceiptInfoRow {
  label: string;
  value: string;
  /* money-like and number-like values are shown left-to-right */
  ltr?: boolean;
}

export interface ReceiptHeader {
  company_name: string;
  tax_number: string | null;
  address: string | null;
  phone: string | null;
  branch_name: string | null;
  logo_data_uri: string | null;
}

export interface ReceiptQr {
  payload: string;
  /* true while the authority has not accepted the invoice (the QR is a placeholder) */
  is_placeholder: boolean;
}

export interface ReceiptModel {
  doc_type: ReceiptDocType;
  doc_id: string;
  doc_no: string;
  lang: ReceiptLang;
  title: string;
  header: ReceiptHeader;
  info: ReceiptInfoRow[];
  /* names of the 3 line columns: item | qty x price | total */
  columns: { item: string; qty_price: string; total: string };
  lines: ReceiptLine[];
  totals: ReceiptRow[];
  payments: ReceiptRow[];
  currency_label: string;
  decimals: number;
  qr: ReceiptQr | null;
  qr_caption: string;
  /* captions the renderer needs besides the model rows */
  labels: { special_line: string; discount_line: string; tax_number: string };
  /* "copy 2" marker of a reprint (0 = the original) */
  copy_no: number;
  copy_label: string;
  /* extra text lines at the end (thanks, notes) */
  footer: string[];
  /* a status ribbon (draft / cancelled / reversed) */
  ribbon: string | null;
  /* the document figures were frozen by an old snapshot without special tax / taxable figures */
  legacy_snapshot: boolean;
}

export interface ReceiptSettings {
  default_paper: ReceiptPaper;
  show_qr: boolean;
  show_cashier: boolean;
  show_printed_at: boolean;
  show_tax_number: boolean;
  show_branch_name: boolean;
  thanks_text_ar: string;
  thanks_text_en: string;
  footer_note: string | null;
}

export interface ReceiptRenderOptions {
  paper: ReceiptPaper;
  autoprint: boolean;
  fontCss: string | null;
}
