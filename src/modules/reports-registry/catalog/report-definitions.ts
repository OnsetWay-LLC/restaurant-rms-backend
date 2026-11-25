import { EXTRA_ENDPOINT_REPORTS } from '../../accounting/reports-extra/report-hub.catalog';
import type { BuilderKey } from './report-builders';
import { T1_ENDPOINT_REPORTS } from './extra-endpoint-reports';

/*
 * The report catalog (FR-RPT-001 / 009 / 019 / 020). Three kinds:
 *  - builder:  runs here (POST /reports/:code/runs), sync or async, printable;
 *  - export:   one of the system-tools exports (also runnable and printable here);
 *  - endpoint: an existing per-module endpoint, listed for discovery (the
 *              frontend calls it; it can print the rows with POST /reports/print).
 */

export type ReportGroup =
  | 'sales'
  | 'inventory'
  | 'finance'
  | 'hr'
  | 'kitchen'
  | 'purchasing'
  | 'security'
  | 'system';

export type CommonFilter =
  'date_range' | 'branch' | 'channel' | 'payment_method' | 'as_of';

export interface ReportParamDef {
  name: string;
  type: 'date' | 'uuid' | 'enum' | 'int' | 'string' | 'boolean';
  required?: boolean;
  values?: readonly string[];
  description: string;
  description_ar: string;
}

export type ReportSource =
  | { kind: 'builder'; builder: BuilderKey }
  | { kind: 'export'; key: string }
  | { kind: 'endpoint'; method: 'GET'; path: string };

export interface ReportDefinition {
  code: string;
  group: ReportGroup;
  module: string;
  title: string;
  title_ar: string;
  description: string;
  description_ar: string;
  permission: string;
  scope: 'any' | 'tenant';
  common: CommonFilter[];
  params: ReportParamDef[];
  source: ReportSource;
  /* sync up to this many days of period; a longer period runs async */
  max_sync_days?: number;
  is_mandatory?: boolean;
  supports_comparison?: boolean;
}

export const CHANNELS = [
  'dine_in',
  'takeaway',
  'delivery',
  'drive_thru',
  'kiosk',
  'qr_order',
] as const;
export const PAYMENT_METHODS = [
  'cash',
  'card',
  'wallet',
  'voucher',
  'credit',
  'on_account',
  'bank_transfer',
  'cheque',
] as const;

/* the standard filter bar (FR-RPT-002 / BR-RPT-03): same names in every report */
export const COMMON_FILTER_DEFS: Record<CommonFilter, ReportParamDef[]> = {
  date_range: [
    {
      name: 'date_from',
      type: 'date',
      required: true,
      description: 'Start date (YYYY-MM-DD)',
      description_ar: 'من تاريخ',
    },
    {
      name: 'date_to',
      type: 'date',
      required: true,
      description: 'End date (YYYY-MM-DD)',
      description_ar: 'إلى تاريخ',
    },
  ],
  branch: [
    {
      name: 'branch_id',
      type: 'uuid',
      description: 'One branch inside your scope; empty = all your branches',
      description_ar: 'الفرع (فارغ = كل فروعك)',
    },
  ],
  channel: [
    {
      name: 'channel',
      type: 'enum',
      values: CHANNELS,
      description: 'Sales channel',
      description_ar: 'قناة البيع',
    },
  ],
  payment_method: [
    {
      name: 'payment_method',
      type: 'enum',
      values: PAYMENT_METHODS,
      description: 'Payment method',
      description_ar: 'طريقة الدفع',
    },
  ],
  as_of: [
    {
      name: 'as_of',
      type: 'date',
      description: 'As of date (default today)',
      description_ar: 'بتاريخ (الافتراضي اليوم)',
    },
  ],
};

function def(d: ReportDefinition): ReportDefinition {
  return d;
}

const POS = {
  group: 'sales',
  module: 'pos',
  permission: 'pos.invoice.view',
  scope: 'any',
} as const;

export const BUILDER_REPORTS: ReportDefinition[] = [
  def({
    ...POS,
    code: 'pos.sales_by_item',
    title: 'Sales by item',
    title_ar: 'المبيعات حسب الصنف',
    description:
      'Quantity, gross, discount and net per menu item for invoiced orders.',
    description_ar:
      'الكمية والإجمالي والخصم والصافي لكل صنف من الفواتير الصادرة.',
    common: ['date_range', 'branch', 'channel', 'payment_method'],
    params: [],
    source: { kind: 'builder', builder: 'pos.sales_by_item' },
    max_sync_days: 62,
    is_mandatory: true,
    supports_comparison: true,
  }),
  def({
    ...POS,
    code: 'pos.sales_by_category',
    title: 'Sales by category',
    title_ar: 'المبيعات حسب الفئة',
    description: 'Net sales per menu category.',
    description_ar: 'صافي المبيعات لكل فئة في المنيو.',
    common: ['date_range', 'branch', 'channel', 'payment_method'],
    params: [],
    source: { kind: 'builder', builder: 'pos.sales_by_category' },
    max_sync_days: 62,
    supports_comparison: true,
  }),
  def({
    ...POS,
    code: 'pos.sales_by_hour',
    title: 'Sales by hour',
    title_ar: 'المبيعات حسب الساعة',
    description: 'Invoices and sales per hour of the day (peak hours).',
    description_ar: 'عدد الفواتير والمبيعات لكل ساعة من اليوم (أوقات الذروة).',
    common: ['date_range', 'branch', 'channel', 'payment_method'],
    params: [],
    source: { kind: 'builder', builder: 'pos.sales_by_hour' },
    max_sync_days: 62,
  }),
  def({
    ...POS,
    code: 'pos.discounts',
    title: 'Discounts report',
    title_ar: 'تقرير الخصومات',
    description:
      'Active order discounts by source (manual, promotion, VIP, comp) and reason.',
    description_ar:
      'الخصومات الفعّالة حسب المصدر (يدوي، عروض، VIP، ضيافة) والسبب.',
    common: ['date_range', 'branch', 'channel'],
    params: [],
    source: { kind: 'builder', builder: 'pos.discounts' },
    max_sync_days: 62,
  }),
  def({
    ...POS,
    code: 'pos.payment_methods',
    title: 'Payment methods summary',
    title_ar: 'ملخص طرق الدفع',
    description: 'Payments and tips per payment method.',
    description_ar: 'الدفعات والبقشيش لكل طريقة دفع.',
    common: ['date_range', 'branch', 'channel', 'payment_method'],
    params: [],
    source: { kind: 'builder', builder: 'pos.payment_methods' },
    max_sync_days: 62,
  }),
  def({
    group: 'sales',
    module: 'pos',
    permission: 'ses.handover.view',
    scope: 'any',
    code: 'pos.shift_handover',
    title: 'Shift handover report',
    title_ar: 'تقرير تسليم الورديات',
    description:
      'Cash handovers between shifts / at day close with counted amount and variance.',
    description_ar:
      'تسليم النقد بين الورديات أو عند إغلاق اليوم مع المبلغ المعدود والفرق.',
    common: ['date_range', 'branch'],
    params: [],
    source: { kind: 'builder', builder: 'pos.shift_handover' },
    max_sync_days: 93,
  }),
  def({
    group: 'hr',
    module: 'hr',
    permission: 'hr.employee.view',
    scope: 'any',
    code: 'hr.headcount',
    title: 'Headcount',
    title_ar: 'عدد الموظفين',
    description: 'Employees per branch and department as of a date.',
    description_ar: 'عدد الموظفين لكل فرع وقسم في تاريخ محدد.',
    common: ['as_of', 'branch'],
    params: [],
    source: { kind: 'builder', builder: 'hr.headcount' },
  }),
  def({
    group: 'hr',
    module: 'hr',
    permission: 'hr.employee.view',
    scope: 'any',
    code: 'hr.turnover',
    title: 'Employee turnover',
    title_ar: 'دوران الموظفين',
    description:
      'Opening, hires, terminations, closing and turnover rate per branch.',
    description_ar:
      'أول الفترة والتعيينات وإنهاء الخدمة وآخر الفترة ومعدل الدوران لكل فرع.',
    common: ['date_range', 'branch'],
    params: [],
    source: { kind: 'builder', builder: 'hr.turnover' },
    max_sync_days: 400,
  }),
  def({
    group: 'hr',
    module: 'attendance',
    permission: 'att.leave_ledger.view',
    scope: 'any',
    code: 'hr.leave_balance',
    title: 'Leave balances',
    title_ar: 'أرصدة الإجازات',
    description:
      'Allocated, used and remaining leave days per employee and leave type.',
    description_ar: 'الأيام المخصصة والمستخدمة والمتبقية لكل موظف ونوع إجازة.',
    common: ['branch'],
    params: [
      {
        name: 'year',
        type: 'int',
        description: 'Year (default current)',
        description_ar: 'السنة (الافتراضي الحالية)',
      },
    ],
    source: { kind: 'builder', builder: 'hr.leave_balance' },
  }),
  def({
    group: 'hr',
    module: 'hr',
    permission: 'hr.payroll.view',
    scope: 'any',
    code: 'hr.department_payroll',
    title: 'Payroll by department',
    title_ar: 'الرواتب حسب القسم',
    description:
      'Gross, social security and net pay of posted payroll runs per branch and department.',
    description_ar:
      'الإجمالي والضمان والصافي لمسيّرات الرواتب المرحّلة لكل فرع وقسم.',
    common: ['date_range', 'branch'],
    params: [],
    source: { kind: 'builder', builder: 'hr.department_payroll' },
    max_sync_days: 400,
  }),
  def({
    group: 'kitchen',
    module: 'recipes',
    permission: 'rcp.recipe.view',
    scope: 'any',
    code: 'rcp.margin',
    title: 'Recipe margin',
    title_ar: 'هامش ربح الوصفات',
    description:
      'Menu price, recipe cost and margin per dish (latest cost snapshot).',
    description_ar: 'سعر البيع وتكلفة الوصفة والهامش لكل طبق (آخر لقطة تكلفة).',
    common: ['as_of', 'branch'],
    params: [],
    source: { kind: 'builder', builder: 'rcp.margin' },
  }),
  def({
    group: 'inventory',
    module: 'inventory',
    permission: 'inv.valuation.view',
    scope: 'any',
    code: 'inv.valuation',
    title: 'Inventory valuation',
    title_ar: 'تقييم المخزون',
    description: 'Quantity and value per warehouse and item as of a date.',
    description_ar: 'الكمية والقيمة لكل مستودع وصنف في تاريخ محدد.',
    common: ['as_of', 'branch'],
    params: [
      {
        name: 'warehouse_id',
        type: 'uuid',
        description: 'One warehouse',
        description_ar: 'مستودع محدد',
      },
    ],
    source: { kind: 'builder', builder: 'inv.valuation' },
    is_mandatory: true,
  }),
  def({
    group: 'inventory',
    module: 'inventory',
    permission: 'inv.valuation.view',
    scope: 'any',
    code: 'inv.aging',
    title: 'Inventory aging',
    title_ar: 'أعمار المخزون',
    description:
      'Days since last receipt per item and warehouse with age buckets.',
    description_ar: 'الأيام منذ آخر استلام لكل صنف ومستودع مع الفئات العمرية.',
    common: ['as_of', 'branch'],
    params: [
      {
        name: 'warehouse_id',
        type: 'uuid',
        description: 'One warehouse',
        description_ar: 'مستودع محدد',
      },
    ],
    source: { kind: 'builder', builder: 'inv.aging' },
  }),
  def({
    group: 'inventory',
    module: 'inventory',
    permission: 'inv.movement.view',
    scope: 'any',
    code: 'inv.consumption',
    title: 'Inventory consumption',
    title_ar: 'استهلاك المخزون',
    description: 'Issued and wasted quantities and cost per item in a period.',
    description_ar: 'الكميات المصروفة والهالكة وتكلفتها لكل صنف خلال فترة.',
    common: ['date_range', 'branch'],
    params: [
      {
        name: 'warehouse_id',
        type: 'uuid',
        description: 'One warehouse',
        description_ar: 'مستودع محدد',
      },
    ],
    source: { kind: 'builder', builder: 'inv.consumption' },
    max_sync_days: 93,
  }),
];

function ep(
  code: string,
  group: ReportGroup,
  module: string,
  permission: string,
  title: string,
  title_ar: string,
  path: string,
  scope: 'any' | 'tenant' = 'any',
): ReportDefinition {
  return {
    code,
    group,
    module,
    title,
    title_ar,
    description: title,
    description_ar: title_ar,
    permission,
    scope,
    common: [],
    params: [],
    source: { kind: 'endpoint', method: 'GET', path },
  };
}

/* existing per-module endpoints (paths are relative to /api/v1) */
export const ENDPOINT_REPORTS: ReportDefinition[] = [
  ep(
    'ses.x_report',
    'sales',
    'pos',
    'ses.report.view',
    'Shift X report',
    'تقرير X للوردية',
    '/work-periods/:shiftId/reports/x',
  ),
  ep(
    'ses.z_report',
    'sales',
    'pos',
    'ses.report.view',
    'Shift Z report',
    'تقرير Z للوردية',
    '/work-periods/:shiftId/reports/z',
  ),
  ep(
    'pos.cheques_report',
    'sales',
    'pos',
    'pos.cheque.view',
    'Cheques report',
    'تقرير الشيكات',
    '/pos/cheques/reports',
  ),
  ep(
    'pos.qr_summary',
    'sales',
    'pos',
    'pos.qr.report',
    'QR ordering summary',
    'ملخص الطلب بالـ QR',
    '/pos/qr/reports/summary',
  ),
  ep(
    'prm.cost',
    'sales',
    'promotions',
    'report.promotion_cost.view',
    'Promotion cost',
    'تكلفة العروض',
    '/promotions/reports/cost',
  ),
  ep(
    'sal.aging',
    'sales',
    'sales',
    'sal.aging.view',
    'Receivables aging',
    'أعمار الذمم المدينة',
    '/sales/reports/aging',
  ),
  ep(
    'sal.customer_analytics',
    'sales',
    'sales',
    'sal.report.view',
    'Customer analytics',
    'تحليلات العملاء',
    '/sales/reports/customer-analytics',
  ),
  ep(
    'rcp.cost_report',
    'kitchen',
    'recipes',
    'rcp.recipe.view',
    'Recipe cost report',
    'تقرير تكلفة الوصفات',
    '/recipes/cost-report',
  ),
  ep(
    'pur.open_orders',
    'purchasing',
    'purchasing',
    'pur.report.view',
    'Open purchase orders',
    'أوامر الشراء المفتوحة',
    '/purchasing/reports/open-orders',
  ),
  ep(
    'pur.ap_aging',
    'purchasing',
    'purchasing',
    'pur.report.view',
    'Payables aging',
    'أعمار الذمم الدائنة',
    '/purchasing/reports/ap-aging',
  ),
  ep(
    'pur.by_supplier',
    'purchasing',
    'purchasing',
    'pur.report.view',
    'Purchases by supplier',
    'المشتريات حسب المورد',
    '/purchasing/reports/purchases-by-supplier',
  ),
  ep(
    'pur.by_item',
    'purchasing',
    'purchasing',
    'pur.report.view',
    'Purchases by item',
    'المشتريات حسب الصنف',
    '/purchasing/reports/purchases-by-item',
  ),
  ep(
    'pur.price_variance',
    'purchasing',
    'purchasing',
    'pur.report.view',
    'Price variance',
    'فروقات الأسعار',
    '/purchasing/reports/price-variance',
  ),
  ep(
    'pur.receipts_not_invoiced',
    'purchasing',
    'purchasing',
    'pur.report.view',
    'Receipts not invoiced',
    'استلامات غير مفوترة',
    '/purchasing/reports/receipts-not-invoiced',
  ),
  ep(
    'pur.supplier_performance',
    'purchasing',
    'purchasing',
    'pur.report.view',
    'Supplier performance',
    'أداء الموردين',
    '/purchasing/reports/supplier-performance',
  ),
  ep(
    'pur.supplier_reconciliation',
    'purchasing',
    'purchasing',
    'pur.report.view',
    'Supplier reconciliation',
    'مطابقة الموردين',
    '/purchasing/reports/supplier-reconciliation',
  ),
  ep(
    'acc.general_ledger',
    'finance',
    'accounting',
    'acc.general-ledger.view',
    'General ledger',
    'دفتر الأستاذ',
    '/accounting/general-ledger',
  ),
  ep(
    'acc.consolidated',
    'finance',
    'accounting',
    'acc.coa-consolidated.view',
    'Consolidated report',
    'التقرير الموحّد',
    '/accounting/reports/consolidated',
    'tenant',
  ),
  ep(
    'dsh.summary',
    'system',
    'dashboard',
    'dashboard.view',
    'Dashboard summary',
    'ملخص لوحة المؤشرات',
    '/dashboard/summary',
  ),
  /* R2_REPORT_COVERAGE */
  ...EXTRA_ENDPOINT_REPORTS,
  ...T1_ENDPOINT_REPORTS,
];

/* which group / module an auto-listed system-tools export belongs to */
export function exportGroup(module: string): ReportGroup {
  switch (module) {
    case 'accounting':
      return 'finance';
    case 'purchasing':
      return 'purchasing';
    case 'inventory':
      return 'inventory';
    case 'hr':
    case 'attendance':
      return 'hr';
    case 'pos':
    case 'sales':
    case 'crm':
      return 'sales';
    default:
      return 'system';
  }
}
