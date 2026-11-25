export const APP = 'app';

/*
 * The module codes used by the activation guard. They are the module_code
 * values the owner enters in organization/activations (upper case, 2-20).
 */
export const GLUE_MODULES = {
  POS: 'POS',
  SAL: 'SAL',
  PUR: 'PUR',
  INV: 'INV',
  TRF: 'TRF',
  HRM: 'HRM',
  ACC: 'ACC',
  DRC: 'DRC',
} as const;

export type GlueModuleCode = (typeof GLUE_MODULES)[keyof typeof GLUE_MODULES];

export const GLUE_MODULE_LABELS: {
  code: GlueModuleCode;
  name_en: string;
  name_ar: string;
  guards: string;
}[] = [
  {
    code: 'POS',
    name_en: 'Point of sale',
    name_ar: 'نقطة البيع',
    guards: 'opening a POS order',
  },
  {
    code: 'SAL',
    name_en: 'Sales',
    name_ar: 'المبيعات',
    guards:
      'quotes, orders, delivery notes, invoices, credit notes, receipt / payment vouchers',
  },
  {
    code: 'PUR',
    name_en: 'Purchasing',
    name_ar: 'المشتريات',
    guards: 'purchase requests, orders, goods receipts, purchase invoices',
  },
  {
    code: 'INV',
    name_en: 'Inventory',
    name_ar: 'المخزون',
    guards: 'stock receipt / issue vouchers and stock counts',
  },
  {
    code: 'TRF',
    name_en: 'Transfers',
    name_ar: 'التحويلات',
    guards: 'creating a warehouse transfer',
  },
  {
    code: 'HRM',
    name_en: 'Payroll',
    name_ar: 'الرواتب',
    guards: 'creating a payroll run (head office branch)',
  },
  {
    code: 'ACC',
    name_en: 'Accounting',
    name_ar: 'المحاسبة',
    guards: 'manual journal entries (book branch)',
  },
  {
    code: 'DRC',
    name_en: 'Direct channels',
    name_ar: 'القنوات المباشرة',
    guards: 'online checkout and reservations',
  },
];

/* the events of the posting-rules catalog that the flows now try before their fixed mapping keys */
export const RULE_EVENTS_WIRED = [
  'sal.invoice',
  'pur.invoice',
  'hr.payroll',
  'cash_voucher.payment',
  'cash_voucher.receipt',
  'trf.transfer',
];

/* document types that take their number from DocumentNumberingService */
export const NUMBERING_WIRED = [
  'inv_in',
  'inv_out',
  'inv_transfer',
  'inv_count',
  'sal_quote',
  'sal_order',
  'sal_contract',
  'sal_invoice',
  'sal_receipt',
  'sal_credit_note',
  'sal_delivery_note',
  'sal_payment',
  'pur_request',
  'pur_order',
  'pur_receipt',
  'pur_invoice',
  'acc_journal',
];

export function isIsoDay(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}
