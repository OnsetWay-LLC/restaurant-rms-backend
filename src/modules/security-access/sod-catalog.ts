/*
 * Catalog of the steps that a same_document segregation-of-duties rule can use
 * (FR-SEC SoD). Every action is 'METHOD route' of a real endpoint, grouped by the
 * document it works on. Both steps of a rule must belong to the same document.
 * stage: create | submit | approve | post | pay | void | reverse | other.
 * Add a document or a step here when a new workflow endpoint is built.
 */
export type SodStage =
  | 'create'
  | 'submit'
  | 'approve'
  | 'post'
  | 'pay'
  | 'void'
  | 'reverse'
  | 'other';

export interface SodCatalogAction {
  action: string;
  stage: SodStage;
  label_ar: string;
  label_en: string;
}

export interface SodCatalogDocument {
  document: string;
  label_ar: string;
  label_en: string;
  actions: SodCatalogAction[];
}

function doc(
  document: string,
  label_ar: string,
  label_en: string,
  base: string,
  steps: [string, SodStage, string, string][],
): SodCatalogDocument {
  return {
    document,
    label_ar,
    label_en,
    actions: steps.map(([suffix, stage, ar, en]) => ({
      action: `POST ${base}${suffix}`,
      stage,
      label_ar: ar,
      label_en: en,
    })),
  };
}

export const SOD_CATALOG: SodCatalogDocument[] = [
  doc(
    'accounting.journal_entry',
    'قيد يومية',
    'Journal entry',
    '/accounting/journal-entries',
    [
      ['', 'create', 'إنشاء القيد', 'Create the entry'],
      [
        '/:id/actions/submit',
        'submit',
        'إرسال القيد للموافقة',
        'Submit the entry',
      ],
      [
        '/:id/actions/approve',
        'approve',
        'الموافقة على القيد',
        'Approve the entry',
      ],
      ['/:id/actions/reject', 'other', 'رفض القيد', 'Reject the entry'],
      ['/:id/actions/reverse', 'reverse', 'عكس القيد', 'Reverse the entry'],
    ],
  ),
  doc(
    'accounting.cash_voucher',
    'سند نقدي',
    'Cash voucher',
    '/accounting/cash-vouchers',
    [
      ['', 'create', 'إنشاء السند', 'Create the voucher'],
      ['/:id/void', 'void', 'إلغاء السند', 'Void the voucher'],
    ],
  ),
  doc(
    'accounting.asset_disposal',
    'استبعاد أصل ثابت',
    'Fixed asset disposal',
    '/accounting/fixed-assets/disposals',
    [
      [
        '/:id/actions/approve',
        'approve',
        'الموافقة على الاستبعاد',
        'Approve the disposal',
      ],
      ['/:id/actions/reject', 'other', 'رفض الاستبعاد', 'Reject the disposal'],
      ['/:id/actions/cancel', 'void', 'إلغاء الاستبعاد', 'Cancel the disposal'],
    ],
  ),
  doc('banking.transfer', 'تحويل بنكي', 'Bank transfer', '/banking/transfers', [
    ['', 'create', 'إنشاء التحويل', 'Create the transfer'],
    [
      '/:id/actions/approve',
      'approve',
      'الموافقة على التحويل',
      'Approve the transfer',
    ],
    [
      '/:id/actions/void',
      'void',
      'طلب إلغاء التحويل',
      'Request voiding the transfer',
    ],
    [
      '/:id/actions/void-approve',
      'void',
      'الموافقة على إلغاء التحويل',
      'Approve voiding the transfer',
    ],
    [
      '/:id/actions/void-reject',
      'other',
      'رفض إلغاء التحويل',
      'Reject voiding the transfer',
    ],
  ]),
  doc(
    'banking.cash_deposit',
    'إيداع نقدي',
    'Cash deposit',
    '/banking/cash-deposits',
    [
      ['', 'create', 'إنشاء الإيداع', 'Create the deposit'],
      [
        '/:id/actions/approve',
        'approve',
        'الموافقة على الإيداع',
        'Approve the deposit',
      ],
      [
        '/:id/actions/void',
        'void',
        'طلب إلغاء الإيداع',
        'Request voiding the deposit',
      ],
      [
        '/:id/actions/void-approve',
        'void',
        'الموافقة على إلغاء الإيداع',
        'Approve voiding the deposit',
      ],
    ],
  ),
  doc(
    'banking.reconciliation_report',
    'تقرير مطابقة بنكية',
    'Bank reconciliation report',
    '/banking/reconciliation-reports',
    [
      ['', 'create', 'إنشاء التقرير', 'Create the report'],
      [
        '/:id/actions/approve',
        'approve',
        'اعتماد التقرير',
        'Approve the report',
      ],
    ],
  ),
  doc(
    'purchasing.request',
    'طلب شراء',
    'Purchase request',
    '/purchasing/purchase-requests',
    [
      ['', 'create', 'إنشاء الطلب', 'Create the request'],
      ['/:id/actions/submit', 'submit', 'إرسال الطلب', 'Submit the request'],
      ['/:id/actions/cancel', 'void', 'إلغاء الطلب', 'Cancel the request'],
    ],
  ),
  doc(
    'purchasing.order',
    'أمر شراء',
    'Purchase order',
    '/purchasing/purchase-orders',
    [
      ['', 'create', 'إنشاء الأمر', 'Create the order'],
      ['/:id/actions/submit', 'submit', 'إرسال الأمر', 'Submit the order'],
      ['/:id/actions/close', 'other', 'إغلاق الأمر', 'Close the order'],
      ['/:id/actions/cancel', 'void', 'إلغاء الأمر', 'Cancel the order'],
    ],
  ),
  doc(
    'purchasing.goods_receipt',
    'استلام بضاعة',
    'Goods receipt',
    '/purchasing/goods-receipts',
    [
      ['', 'create', 'إنشاء الاستلام', 'Create the receipt'],
      [
        '/:id/actions/approve-over-receipt',
        'approve',
        'الموافقة على الزيادة بالاستلام',
        'Approve the over-receipt',
      ],
      ['/:id/actions/post', 'post', 'ترحيل الاستلام', 'Post the receipt'],
      [
        '/:id/actions/reverse',
        'reverse',
        'عكس الاستلام',
        'Reverse the receipt',
      ],
      ['/:id/actions/cancel', 'void', 'إلغاء الاستلام', 'Cancel the receipt'],
    ],
  ),
  doc(
    'purchasing.invoice',
    'فاتورة مشتريات',
    'Purchase invoice',
    '/purchasing/invoices',
    [
      ['', 'create', 'إنشاء الفاتورة', 'Create the invoice'],
      [
        '/:id/actions/submit',
        'submit',
        'إرسال الفاتورة للموافقة',
        'Submit the invoice',
      ],
      [
        '/:id/actions/approve',
        'approve',
        'الموافقة على الفاتورة',
        'Approve the invoice',
      ],
      ['/:id/actions/reject', 'other', 'رفض الفاتورة', 'Reject the invoice'],
      ['/:id/actions/post', 'post', 'ترحيل الفاتورة', 'Post the invoice'],
      ['/:id/payments', 'pay', 'دفع الفاتورة', 'Pay the invoice'],
      [
        '/:id/actions/reverse',
        'reverse',
        'عكس الفاتورة',
        'Reverse the invoice',
      ],
      ['/:id/actions/cancel', 'void', 'إلغاء الفاتورة', 'Cancel the invoice'],
    ],
  ),
  doc(
    'purchasing.return',
    'مرتجع مشتريات',
    'Supplier return',
    '/purchasing/returns',
    [
      ['', 'create', 'إنشاء المرتجع', 'Create the return'],
      ['/:id/actions/submit', 'submit', 'إرسال المرتجع', 'Submit the return'],
      [
        '/:id/actions/approve',
        'approve',
        'الموافقة على المرتجع',
        'Approve the return',
      ],
      ['/:id/actions/reject', 'other', 'رفض المرتجع', 'Reject the return'],
      ['/:id/actions/post', 'post', 'ترحيل المرتجع', 'Post the return'],
      ['/:id/actions/reverse', 'reverse', 'عكس المرتجع', 'Reverse the return'],
      ['/:id/actions/cancel', 'void', 'إلغاء المرتجع', 'Cancel the return'],
    ],
  ),
  doc(
    'purchasing.debit_note',
    'إشعار مدين',
    'Debit note',
    '/purchasing/debit-notes',
    [
      ['', 'create', 'إنشاء الإشعار', 'Create the note'],
      ['/:id/actions/post', 'post', 'ترحيل الإشعار', 'Post the note'],
      ['/:id/actions/cancel', 'void', 'إلغاء الإشعار', 'Cancel the note'],
    ],
  ),
  doc(
    'purchasing.landed_cost',
    'تكاليف إضافية للشراء',
    'Landed cost',
    '/purchasing/landed-costs',
    [
      ['', 'create', 'إنشاء التكلفة', 'Create the landed cost'],
      ['/:id/actions/post', 'post', 'ترحيل التكلفة', 'Post the landed cost'],
      [
        '/:id/actions/reverse',
        'reverse',
        'عكس التكلفة',
        'Reverse the landed cost',
      ],
    ],
  ),
  doc('sales.invoice', 'فاتورة مبيعات', 'Sales invoice', '/sales/invoices', [
    ['', 'create', 'إنشاء الفاتورة', 'Create the invoice'],
    [
      '/:id/actions/submit',
      'submit',
      'إرسال الفاتورة للموافقة',
      'Submit the invoice',
    ],
    [
      '/:id/actions/approve',
      'approve',
      'الموافقة على الفاتورة',
      'Approve the invoice',
    ],
    ['/:id/actions/post', 'post', 'ترحيل الفاتورة', 'Post the invoice'],
    [
      '/:id/actions/void',
      'void',
      'إلغاء الفاتورة بعد الترحيل',
      'Void the invoice',
    ],
    ['/:id/actions/cancel', 'void', 'إلغاء الفاتورة', 'Cancel the invoice'],
  ]),
  doc('sales.credit_note', 'إشعار دائن', 'Credit note', '/sales/credit-notes', [
    ['', 'create', 'إنشاء الإشعار', 'Create the note'],
    ['/:id/post', 'post', 'ترحيل الإشعار', 'Post the note'],
    ['/:id/cancel', 'void', 'إلغاء الإشعار', 'Cancel the note'],
  ]),
  doc(
    'sales.receipt_voucher',
    'سند قبض',
    'Receipt voucher',
    '/sales/receipt-vouchers',
    [
      ['', 'create', 'إنشاء السند', 'Create the voucher'],
      ['/:id/post', 'post', 'ترحيل السند', 'Post the voucher'],
      ['/:id/void', 'void', 'إلغاء السند بعد الترحيل', 'Void the voucher'],
      ['/:id/cancel', 'void', 'إلغاء السند', 'Cancel the voucher'],
    ],
  ),
  doc(
    'sales.payment_voucher',
    'سند صرف',
    'Payment voucher',
    '/sales/payment-vouchers',
    [
      ['', 'create', 'إنشاء السند', 'Create the voucher'],
      ['/:id/approve', 'approve', 'الموافقة على السند', 'Approve the voucher'],
      ['/:id/post', 'post', 'ترحيل السند', 'Post the voucher'],
      ['/:id/void', 'void', 'إلغاء السند بعد الترحيل', 'Void the voucher'],
      ['/:id/cancel', 'void', 'إلغاء السند', 'Cancel the voucher'],
    ],
  ),
  doc(
    'sales.document',
    'عرض سعر / طلب بيع',
    'Quote / sales order',
    '/sales/documents',
    [
      ['', 'create', 'إنشاء المستند', 'Create the document'],
      ['/:id/confirm', 'approve', 'تأكيد المستند', 'Confirm the document'],
      ['/:id/reject', 'other', 'رفض المستند', 'Reject the document'],
      ['/:id/cancel', 'void', 'إلغاء المستند', 'Cancel the document'],
    ],
  ),
  doc('hr.payroll_run', 'مسير رواتب', 'Payroll run', '/hr/payroll-runs', [
    ['', 'create', 'إنشاء المسير', 'Create the run'],
    ['/:id/actions/calculate', 'other', 'احتساب المسير', 'Calculate the run'],
    [
      '/:id/actions/submit',
      'submit',
      'إرسال المسير للموافقة',
      'Submit the run',
    ],
    [
      '/:id/actions/approve',
      'approve',
      'الموافقة على المسير',
      'Approve the run',
    ],
    ['/:id/actions/reject', 'other', 'رفض المسير', 'Reject the run'],
    ['/:id/actions/cancel', 'void', 'إلغاء المسير', 'Cancel the run'],
  ]),
  doc(
    'hr.employee_advance',
    'سلفة موظف',
    'Employee advance',
    '/employee-advances/requests',
    [
      ['', 'create', 'إنشاء طلب السلفة', 'Create the request'],
      [
        '/:id/actions/manager-approve',
        'approve',
        'موافقة المدير',
        'Manager approval',
      ],
      [
        '/:id/actions/hr-approve',
        'approve',
        'موافقة الموارد البشرية',
        'HR approval',
      ],
      ['/:id/actions/reject', 'other', 'رفض الطلب', 'Reject the request'],
      ['/:id/actions/cancel', 'void', 'إلغاء الطلب', 'Cancel the request'],
    ],
  ),
  doc(
    'inventory.stock_count',
    'جرد مخزون',
    'Stock count',
    '/inventory/stock-counts',
    [
      ['', 'create', 'إنشاء الجرد', 'Create the count'],
      ['/:id/actions/submit', 'submit', 'إرسال الجرد', 'Submit the count'],
      [
        '/:id/actions/approve',
        'approve',
        'الموافقة على الجرد',
        'Approve the count',
      ],
      ['/:id/actions/reject', 'other', 'رفض الجرد', 'Reject the count'],
      ['/:id/actions/cancel', 'void', 'إلغاء الجرد', 'Cancel the count'],
    ],
  ),
  doc(
    'inventory.voucher',
    'سند مخزون',
    'Stock voucher',
    '/inventory/vouchers',
    [
      ['/:id/actions/submit', 'submit', 'إرسال السند', 'Submit the voucher'],
      [
        '/:id/actions/approve',
        'approve',
        'الموافقة على السند',
        'Approve the voucher',
      ],
      ['/:id/actions/reject', 'other', 'رفض السند', 'Reject the voucher'],
      ['/:id/actions/post', 'post', 'ترحيل السند', 'Post the voucher'],
      ['/:id/actions/reverse', 'reverse', 'عكس السند', 'Reverse the voucher'],
      ['/:id/actions/cancel', 'void', 'إلغاء السند', 'Cancel the voucher'],
    ],
  ),
  doc(
    'transfers.request',
    'تحويل بين مستودعات',
    'Warehouse transfer',
    '/transfers/requests',
    [
      ['', 'create', 'إنشاء طلب التحويل', 'Create the transfer request'],
      ['/:id/actions/submit', 'submit', 'إرسال الطلب', 'Submit the request'],
      [
        '/:id/actions/approve',
        'approve',
        'الموافقة على الطلب',
        'Approve the request',
      ],
      ['/:id/actions/reject', 'other', 'رفض الطلب', 'Reject the request'],
      [
        '/:id/actions/reverse',
        'reverse',
        'عكس التحويل',
        'Reverse the transfer',
      ],
      ['/:id/actions/cancel', 'void', 'إلغاء الطلب', 'Cancel the request'],
    ],
  ),
];

export interface SodRuleLabels {
  name_ar: string;
  name_en: string;
  description_ar: string;
  description_en: string;
}

/* labels of the ready-made rules (by their fixed code) */
export const SOD_RULE_LABELS: Record<string, SodRuleLabels> = {
  JE_CREATE_APPROVE: {
    name_ar: 'قيد اليومية: من أنشأ القيد لا يوافق عليه',
    name_en: 'Journal entry: creator cannot approve',
    description_ar:
      'المستخدم الذي أنشأ قيد اليومية لا يستطيع الموافقة على نفس القيد.',
    description_en:
      'The user who created a journal entry may not approve the same entry.',
  },
  PINV_CREATE_APPROVE: {
    name_ar: 'فاتورة المشتريات: من أنشأها لا يوافق عليها',
    name_en: 'Purchase invoice: creator cannot approve',
    description_ar:
      'المستخدم الذي أنشأ فاتورة المشتريات لا يستطيع الموافقة على نفس الفاتورة.',
    description_en:
      'The user who created a purchase invoice may not approve the same invoice.',
  },
  PINV_APPROVE_POST: {
    name_ar: 'فاتورة المشتريات: من وافق عليها لا يرحّلها',
    name_en: 'Purchase invoice: approver cannot post',
    description_ar:
      'المستخدم الذي وافق على فاتورة المشتريات لا يستطيع ترحيل نفس الفاتورة.',
    description_en:
      'The user who approved a purchase invoice may not post the same invoice.',
  },
};

function normalize(action: string): string {
  return action
    .trim()
    .replace(/\/:[A-Za-z0-9_]+/g, '/:p')
    .replace(/\/+$/, '');
}

/* the catalog document and step of an action text, or undefined */
export function sodActionInfo(
  action: string | null | undefined,
): { document: SodCatalogDocument; step: SodCatalogAction } | undefined {
  if (!action) return undefined;

  const wanted = normalize(action);

  for (const document of SOD_CATALOG) {
    const step = document.actions.find(
      (entry) => normalize(entry.action) === wanted,
    );

    if (step) return { document, step };
  }

  return undefined;
}
