import type {
  AccountType,
  FinancialStatement,
  MappingKey,
  NormalBalance,
} from './accounting.constants';

/*
 * ACC-ENT — the restaurant chart of the ERP design (2026-10-22).
 *
 * Levels 1–3 are the "types" (created in every mode); level 4 are the
 * accounts (auto / semi only). The parent of a code is its prefix:
 * 1 → 11 → 1101 → 1101001.
 *
 * Project additions (accounts the existing postings need and the design
 * does not list): 1105005 goods in transit, 3202003 opening balances,
 * 6501003 exchange differences.
 */
export interface ChartType {
  code: string;
  name: string;
  type: AccountType;
  normal: NormalBalance;
  statement: FinancialStatement;
}

export interface ChartNode {
  code: string;
  name: string;
  /* system account: posting rule key */
  key?: MappingKey;
  /* the nature differs from the type (contra accounts) */
  normal?: NormalBalance;
  /* created in branch books only */
  branchOnly?: boolean;
}

export const CHART_TYPES: ChartType[] = [
  {
    code: '1',
    name: 'الأصول',
    type: 'asset',
    normal: 'debit',
    statement: 'balance_sheet',
  },
  {
    code: '2',
    name: 'الخصوم',
    type: 'liability',
    normal: 'credit',
    statement: 'balance_sheet',
  },
  {
    code: '3',
    name: 'حقوق الملكية',
    type: 'equity',
    normal: 'credit',
    statement: 'balance_sheet',
  },
  {
    code: '4',
    name: 'الإيرادات',
    type: 'revenue',
    normal: 'credit',
    statement: 'income_statement',
  },
  {
    code: '5',
    name: 'تكلفة المبيعات',
    type: 'expense',
    normal: 'debit',
    statement: 'income_statement',
  },
  {
    code: '6',
    name: 'المصاريف',
    type: 'expense',
    normal: 'debit',
    statement: 'income_statement',
  },
  /* the nature and statement are chosen on each level-4 account */
  {
    code: '9',
    name: 'أخرى',
    type: 'other',
    normal: 'debit',
    statement: 'balance_sheet',
  },
];

/*
 * Levels 2 and 3 (created in every mode).
 */
export const CHART_GROUPS: ChartNode[] = [
  { code: '11', name: 'الأصول المتداولة' },
  { code: '1101', name: 'النقدية' },
  { code: '1102', name: 'البنوك' },
  { code: '1103', name: 'تحصيلات قيد التسوية' },
  { code: '1104', name: 'الذمم المدينة' },
  { code: '1105', name: 'المخزون' },
  { code: '1106', name: 'مدفوعات مقدّمة' },
  { code: '1107', name: 'ضريبة المدخلات' },
  { code: '1108', name: 'جاري الفروع' },
  { code: '1199', name: 'أصول متداولة أخرى' },
  { code: '12', name: 'الأصول غير المتداولة' },
  { code: '1201', name: 'الممتلكات والمعدات' },
  { code: '1202', name: 'مجمّع الاستهلاك', normal: 'credit' },
  { code: '1203', name: 'الأصول غير الملموسة' },
  { code: '1299', name: 'أصول غير متداولة أخرى' },
  { code: '19', name: 'أصول أخرى' },
  { code: '1999', name: 'أخرى' },

  { code: '21', name: 'الخصوم المتداولة' },
  { code: '2101', name: 'الذمم الدائنة' },
  { code: '2102', name: 'الضرائب المستحقة' },
  { code: '2103', name: 'مستحقات الموظفين' },
  { code: '2104', name: 'التزامات للعملاء' },
  { code: '2105', name: 'جاري المركز الرئيسي' },
  { code: '2106', name: 'مصاريف مستحقة' },
  { code: '2199', name: 'خصوم متداولة أخرى' },
  { code: '22', name: 'الخصوم غير المتداولة' },
  { code: '2201', name: 'القروض طويلة الأجل' },
  { code: '2202', name: 'المخصّصات' },
  { code: '2299', name: 'خصوم غير متداولة أخرى' },
  { code: '29', name: 'خصوم أخرى' },
  { code: '2999', name: 'أخرى' },

  { code: '31', name: 'رأس المال' },
  { code: '3101', name: 'رأس المال المدفوع' },
  { code: '3199', name: 'أخرى' },
  { code: '32', name: 'الاحتياطيات والأرباح' },
  { code: '3201', name: 'الاحتياطيات' },
  { code: '3202', name: 'الأرباح' },
  { code: '3299', name: 'أخرى' },
  { code: '33', name: 'جاري المالك والشركاء' },
  { code: '3301', name: 'المسحوبات' },
  { code: '3399', name: 'أخرى' },
  { code: '39', name: 'حقوق ملكية أخرى' },
  { code: '3999', name: 'أخرى' },

  { code: '41', name: 'إيرادات المبيعات' },
  { code: '4101', name: 'مبيعات الطعام' },
  { code: '4102', name: 'مبيعات المشروبات' },
  { code: '4103', name: 'الرسوم' },
  { code: '4199', name: 'أخرى' },
  { code: '42', name: 'خصومات ومردودات المبيعات', normal: 'debit' },
  { code: '4201', name: 'الخصومات', normal: 'debit' },
  { code: '4202', name: 'المرتجعات', normal: 'debit' },
  { code: '4299', name: 'أخرى', normal: 'debit' },
  { code: '43', name: 'إيرادات أخرى' },
  { code: '4301', name: 'إيرادات متنوعة' },
  { code: '4399', name: 'أخرى' },
  { code: '49', name: 'إيرادات أخرى غير مصنّفة' },
  { code: '4999', name: 'أخرى' },

  { code: '51', name: 'تكلفة المواد' },
  { code: '5101', name: 'تكلفة الطعام' },
  { code: '5102', name: 'تكلفة المشروبات' },
  { code: '5103', name: 'تكلفة التغليف' },
  { code: '5199', name: 'أخرى' },
  { code: '52', name: 'فروقات المخزون' },
  { code: '5201', name: 'الهدر والتالف' },
  { code: '5202', name: 'فروقات الجرد' },
  { code: '5203', name: 'وجبات الموظفين' },
  { code: '5299', name: 'أخرى' },
  { code: '59', name: 'تكلفة أخرى' },
  { code: '5999', name: 'أخرى' },

  { code: '61', name: 'مصاريف الموظفين' },
  { code: '6101', name: 'الرواتب والأجور' },
  { code: '6102', name: 'المنافع' },
  { code: '6199', name: 'أخرى' },
  { code: '62', name: 'مصاريف المكان' },
  { code: '6201', name: 'الإيجار' },
  { code: '6202', name: 'المرافق' },
  { code: '6203', name: 'الصيانة' },
  { code: '6299', name: 'أخرى' },
  { code: '63', name: 'مصاريف البيع' },
  { code: '6301', name: 'العمولات' },
  { code: '6302', name: 'التسويق' },
  { code: '6303', name: 'فروقات الصندوق' },
  { code: '6399', name: 'أخرى' },
  { code: '64', name: 'مصاريف إدارية' },
  { code: '6401', name: 'الاشتراكات' },
  { code: '6402', name: 'الرسوم والتراخيص' },
  { code: '6403', name: 'الاستهلاك' },
  { code: '6499', name: 'أخرى' },
  { code: '65', name: 'مصاريف مالية' },
  { code: '6501', name: 'مصاريف بنكية' },
  { code: '6599', name: 'أخرى' },
  { code: '69', name: 'مصاريف أخرى' },
  { code: '6901', name: 'ضريبة الدخل' },
  { code: '6999', name: 'أخرى' },

  { code: '99', name: 'أخرى' },
  { code: '9999', name: 'أخرى' },
];

/*
 * Level 4 (auto / semi only). 1108xxx (one per branch, mother book) is
 * created by the system when a branch book is opened.
 */
export const CHART_ACCOUNTS: ChartNode[] = [
  { code: '1101001', name: 'صندوق الكاشير', key: 'cash_drawer' },
  { code: '1101002', name: 'الصندوق الرئيسي', key: 'cash_main' },
  { code: '1101003', name: 'العهدة النثرية' },
  { code: '1102001', name: 'الحساب البنكي الجاري' },
  { code: '1103001', name: 'تحصيلات البطاقات', key: 'card_clearing' },
  {
    code: '1103002',
    name: 'المحافظ الإلكترونية والتحويل الفوري',
    key: 'wallet_clearing',
  },
  {
    code: '1103003',
    name: 'تحصيلات تطبيقات التوصيل',
    key: 'delivery_app_clearing',
  },
  {
    code: '1103004',
    name: 'شيكات تحت التحصيل',
    key: 'cheques_under_collection',
  },
  {
    code: '1104001',
    name: 'ذمم العملاء – البيع الآجل',
    key: 'accounts_receivable',
  },
  { code: '1104002', name: 'سلف الموظفين', key: 'employee_advances' },
  { code: '1105001', name: 'مخزون المواد الغذائية', key: 'inventory_food' },
  { code: '1105002', name: 'مخزون المشروبات', key: 'inventory_beverage' },
  { code: '1105003', name: 'مواد التغليف', key: 'inventory_packaging' },
  { code: '1105004', name: 'المستهلكات والتنظيف' },
  { code: '1105005', name: 'بضاعة بالطريق', key: 'inventory_in_transit' },
  { code: '1106001', name: 'إيجار مدفوع مقدّماً' },
  { code: '1106002', name: 'تأمينات مستردّة' },
  { code: '1107001', name: 'ضريبة المبيعات على المشتريات', key: 'input_vat' },
  { code: '1199001', name: 'أخرى' },
  { code: '1201001', name: 'معدات المطبخ' },
  { code: '1201002', name: 'الأثاث والديكور' },
  { code: '1201003', name: 'أجهزة نقاط البيع والحاسوب' },
  { code: '1201004', name: 'السيارات' },
  { code: '1202001', name: 'مجمّع استهلاك المعدات' },
  { code: '1202002', name: 'مجمّع استهلاك الأثاث' },
  { code: '1202003', name: 'مجمّع استهلاك الأجهزة' },
  { code: '1202004', name: 'مجمّع استهلاك السيارات' },
  { code: '1203001', name: 'البرمجيات والتراخيص' },
  { code: '1299001', name: 'أخرى' },
  { code: '1999001', name: 'أخرى' },

  { code: '2101001', name: 'الموردون', key: 'accounts_payable' },
  { code: '2102001', name: 'ضريبة المبيعات المستحقة', key: 'vat_payable' },
  { code: '2102002', name: 'ضريبة الدخل المستحقة', key: 'income_tax_payable' },
  { code: '2103001', name: 'الرواتب المستحقة', key: 'salaries_payable' },
  { code: '2103002', name: 'البقشيش المستحق للموظفين', key: 'tips_payable' },
  {
    code: '2103003',
    name: 'الضمان الاجتماعي المستحق',
    key: 'social_security_payable',
  },
  { code: '2103004', name: 'مخصص نهاية الخدمة', key: 'eos_provision' },
  { code: '2104001', name: 'بطاقات الهدايا والقسائم', key: 'gift_cards' },
  {
    code: '2104002',
    name: 'عربون الحجوزات والطلبات المسبقة',
    key: 'customer_deposits',
  },
  {
    code: '2105001',
    name: 'جاري المركز الرئيسي',
    key: 'head_office_current',
    branchOnly: true,
  },
  { code: '2106001', name: 'كهرباء ومياه مستحقة' },
  { code: '2106002', name: 'إيجار مستحق' },
  { code: '2199001', name: 'أخرى' },
  { code: '2201001', name: 'قرض بنكي' },
  { code: '2202001', name: 'مخصّص نهاية الخدمة' },
  { code: '2299001', name: 'أخرى' },
  { code: '2999001', name: 'أخرى' },

  { code: '3101001', name: 'رأس المال' },
  { code: '3199001', name: 'أخرى' },
  { code: '3201001', name: 'الاحتياطي الإجباري' },
  { code: '3202001', name: 'الأرباح المحتجزة', key: 'retained_earnings' },
  {
    code: '3202002',
    name: 'ربح/خسارة السنة الحالية',
    key: 'current_year_profit',
  },
  { code: '3202003', name: 'الأرصدة الافتتاحية', key: 'opening_balances' },
  { code: '3299001', name: 'أخرى' },
  { code: '3301001', name: 'مسحوبات المالك' },
  { code: '3399001', name: 'أخرى' },
  { code: '3999001', name: 'أخرى' },

  { code: '4101001', name: 'صالة', key: 'sales_food_dine_in' },
  { code: '4101002', name: 'سفري', key: 'sales_food_takeaway' },
  { code: '4101003', name: 'توصيل', key: 'sales_food_delivery' },
  { code: '4102001', name: 'صالة', key: 'sales_beverage_dine_in' },
  {
    code: '4102002',
    name: 'سفري وتوصيل',
    key: 'sales_beverage_takeaway_delivery',
  },
  { code: '4103001', name: 'رسوم الخدمة', key: 'service_charge' },
  { code: '4103002', name: 'رسوم التوصيل', key: 'delivery_fee_income' },
  { code: '4199001', name: 'أخرى' },
  { code: '4201001', name: 'خصومات العروض', key: 'discount_promotions' },
  { code: '4201002', name: 'خصومات الموظفين', key: 'discount_staff' },
  { code: '4201003', name: 'ضيافة الإدارة', key: 'discount_hospitality' },
  {
    code: '4202001',
    name: 'مرتجعات بعد إغلاق الوردية',
    key: 'returns_after_shift',
  },
  { code: '4299001', name: 'أخرى' },
  { code: '4301001', name: 'زيادة الصندوق', key: 'cash_over' },
  { code: '4301002', name: 'إيرادات متنوعة' },
  { code: '4301003', name: 'جزاءات الموظفين', key: 'employee_penalty_income' },
  { code: '4399001', name: 'أخرى' },
  { code: '4999001', name: 'أخرى' },

  { code: '5101001', name: 'تكلفة الطعام المباع', key: 'cogs_food' },
  { code: '5102001', name: 'تكلفة المشروبات المباعة', key: 'cogs_beverage' },
  { code: '5103001', name: 'تكلفة مواد التغليف', key: 'cogs_packaging' },
  { code: '5199001', name: 'أخرى' },
  { code: '5201001', name: 'الهدر والتالف', key: 'waste_expense' },
  { code: '5202001', name: 'فروقات الجرد', key: 'inventory_adjustment' },
  { code: '5203001', name: 'وجبات الموظفين', key: 'staff_meals' },
  { code: '5299001', name: 'أخرى' },
  { code: '5999001', name: 'أخرى' },

  { code: '6101001', name: 'الرواتب', key: 'salaries_expense' },
  { code: '6101002', name: 'العمل الإضافي' },
  { code: '6101003', name: 'مصروف نهاية الخدمة', key: 'eos_expense' },
  { code: '6102001', name: 'الضمان الاجتماعي' },
  { code: '6102002', name: 'التأمين الصحي' },
  { code: '6199001', name: 'أخرى' },
  { code: '6201001', name: 'إيجار الفرع' },
  { code: '6202001', name: 'الكهرباء' },
  { code: '6202002', name: 'المياه' },
  { code: '6202003', name: 'الغاز' },
  { code: '6203001', name: 'صيانة المعدات' },
  { code: '6203002', name: 'صيانة المبنى' },
  { code: '6299001', name: 'أخرى' },
  {
    code: '6301001',
    name: 'عمولات تطبيقات التوصيل',
    key: 'delivery_commission',
  },
  { code: '6301002', name: 'عمولات البطاقات', key: 'card_commission' },
  { code: '6302001', name: 'الإعلان والتسويق' },
  { code: '6303001', name: 'عجز الصندوق', key: 'cash_short' },
  { code: '6399001', name: 'أخرى' },
  { code: '6401001', name: 'البرمجيات والاشتراكات' },
  { code: '6402001', name: 'الرسوم الحكومية والتراخيص' },
  { code: '6403001', name: 'مصروف الاستهلاك' },
  { code: '6499001', name: 'أخرى' },
  { code: '6501001', name: 'الرسوم البنكية' },
  { code: '6501002', name: 'الفوائد' },
  { code: '6501003', name: 'فروقات أسعار الصرف', key: 'fx_gain_loss' },
  { code: '6599001', name: 'أخرى' },
  { code: '6901001', name: 'مصروف ضريبة الدخل', key: 'income_tax_expense' },
  { code: '6999001', name: 'أخرى' },
];

/*
 * The «أخرى» bucket of each level: 9 · x9 · xx99 · xxxx999.
 */
export function isOtherCode(code: string, level: number): boolean {
  if (level === 1) return code.endsWith('9');
  if (level === 2) return code.endsWith('9');
  if (level === 3) return code.endsWith('99');
  return code.endsWith('999');
}

export const BRANCH_CURRENT_GROUP = '1108';
export const HEAD_OFFICE_CURRENT_GROUP = '2105';
