/*
 * Which document an entry's (source_module, source_event_id) points to.
 * Each module posts its own kind of id (see the posting call of each
 * module), so a module lists the document types to try. The route and
 * the permission are those of the document's own screen: a link here
 * never replaces the document's own permission check.
 */
export interface LedgerSourceType {
  path: (documentId: string) => string;
  permission: string;
}

export const LEDGER_SOURCE_TYPES: Record<string, LedgerSourceType> = {
  purchase_invoice: {
    path: (id) => `/purchasing/invoices/${id}`,
    permission: 'pur.invoice.view',
  },
  supplier_return: {
    path: (id) => `/purchasing/returns/${id}`,
    permission: 'pur.return.view',
  },
  goods_receipt: {
    path: (id) => `/purchasing/goods-receipts/${id}`,
    permission: 'pur.receipt.view',
  },
  cash_voucher: {
    path: (id) => `/accounting/cash-vouchers/${id}`,
    permission: 'acc.cash-voucher.view',
  },
  payroll_run: {
    path: (id) => `/hr/payroll-runs/${id}`,
    permission: 'hr.payroll.view',
  },
  advance_request: {
    path: (id) => `/employee-advances/requests/${id}`,
    permission: 'hr.advance.view',
  },
  advance_repayment: {
    path: (id) => `/employee-advances/requests/${id}`,
    permission: 'hr.advance.view',
  },
  inventory_voucher: {
    path: (id) => `/inventory/vouchers/${id}`,
    permission: 'inv.voucher.view',
  },
  transfer_voucher: {
    path: (id) => `/transfers/requests/${id}`,
    permission: 'trf.transfer_request.view',
  },
};

export const LEDGER_MODULE_TYPES: Record<string, string[]> = {
  PUR: ['purchase_invoice', 'supplier_return'],
  cash_voucher: ['cash_voucher'],
  HRM: ['payroll_run'],
  ADV: ['advance_request', 'advance_repayment'],
  INV: [
    'inventory_voucher',
    'transfer_voucher',
    'goods_receipt',
    'supplier_return',
  ],
};

export interface LedgerSourceRow {
  type: string;
  ref_id: string;
  number: string | null;
  doc_id: string;
}
