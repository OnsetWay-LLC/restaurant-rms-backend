import { DATA_ENTITIES } from '../data-io/data-entities';

/* Arabic sheet titles for tables that the data-io catalog does not describe */
const EXTRA_TITLES_AR: Record<string, string> = {
  branches: 'الفروع',
  warehouses: 'المستودعات',
  whs_locations: 'مواقع المستودعات',
  whs_access_grants: 'صلاحيات المستودعات',
  inv_batches: 'دفعات المخزون',
  inv_vouchers: 'سندات المخزون',
  inv_voucher_lines: 'بنود سندات المخزون',
  inv_stock_counts: 'جرد المخزون',
  inv_stock_count_lines: 'بنود الجرد',
  trf_transfers: 'التحويلات',
  trf_transfer_lines: 'بنود التحويلات',
  hr_employees: 'الموظفون',
  hr_contracts: 'العقود',
  hr_payroll_runs: 'مسيرات الرواتب',
  hr_payroll_lines: 'بنود الرواتب',
  att_check_ins: 'الحضور والانصراف',
  att_leave_requests: 'طلبات الإجازة',
  adv_advance_requests: 'السلف',
  pos_orders: 'طلبات نقطة البيع',
  pos_order_lines: 'بنود الطلبات',
  pos_payments: 'المدفوعات',
  pos_invoices: 'الفواتير',
  pos_refunds: 'المرتجعات',
  pos_terminals: 'أجهزة نقطة البيع',
  ses_shifts: 'الورديات',
  ses_cash_sessions: 'جلسات الصندوق',
  tbl_tables: 'الطاولات',
  tbl_sections: 'أقسام الصالة',
  hr_tip_pools: 'صناديق البقشيش',
  crm_customers: 'العملاء',
  mnu_item_branch_prices: 'أسعار الأصناف بالفرع',
  rcp_recipes: 'الوصفات',
  pur_purchase_orders: 'أوامر الشراء',
  pur_goods_receipts: 'إيصالات الاستلام',
  pur_invoices: 'فواتير الموردين',
  dlv_orders: 'طلبات التوصيل',
  acc_books: 'الدفاتر المحاسبية',
  acc_accounts: 'الحسابات',
  acc_journal_entries: 'القيود اليومية',
  acc_journal_lines: 'بنود القيود',
  tax_calculation_log: 'سجل احتساب الضريبة',
  sec_user_scope_assignments: 'أدوار المستخدمين بالنطاق',
  sec_users: 'المستخدمون',
  aud_events: 'سجل التدقيق',
};

export function tableTitlesAr(): Map<string, string> {
  const map = new Map<string, string>(Object.entries(EXTRA_TITLES_AR));

  for (const entity of DATA_ENTITIES) {
    if (entity.title_ar && !map.has(entity.table)) {
      map.set(entity.table, entity.title_ar);
    }
  }

  return map;
}
