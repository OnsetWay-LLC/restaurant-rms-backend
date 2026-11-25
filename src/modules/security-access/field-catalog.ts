/*
 * Catalog of the fields that field level security (FR-SEC-024) can protect.
 * field_name is the JSON KEY of the API response (not the column name), because
 * the protection works on the keys of the response of the covered routes.
 * masked turns a value into text (****12): only text fields are maskable;
 * money, numbers, dates and booleans are not (they would change type).
 * Not every key is listed: the sensitive ones are. Add a line to protect more.
 */
export type CatalogFieldType =
  'string' | 'number' | 'money' | 'date' | 'boolean';

export interface CatalogField {
  field_name: string;
  label_ar: string;
  label_en: string;
  group: string;
  type: CatalogFieldType;
  sensitive: boolean;
  maskable: boolean;
}

export interface CatalogResource {
  resource: string;
  label_ar: string;
  label_en: string;
  fields: CatalogField[];
}

/* [field_name, label_ar, label_en, group, type, sensitive] - maskable = type is string */
type Row = [string, string, string, string, CatalogFieldType, boolean];

function build(
  resource: string,
  label_ar: string,
  label_en: string,
  rows: Row[],
): CatalogResource {
  return {
    resource,
    label_ar,
    label_en,
    fields: rows.map(([field_name, ar, en, group, type, sensitive]) => ({
      field_name,
      label_ar: ar,
      label_en: en,
      group,
      type,
      sensitive,
      maskable: type === 'string',
    })),
  };
}

export const FIELD_CATALOG: CatalogResource[] = [
  build('hr.employee', 'الموظف', 'Employee', [
    ['full_name', 'الاسم الكامل', 'Full name', 'personal', 'string', false],
    ['national_id', 'الرقم الوطني', 'National ID', 'personal', 'string', true],
    [
      'date_of_birth',
      'تاريخ الميلاد',
      'Date of birth',
      'personal',
      'date',
      true,
    ],
    ['gender', 'الجنس', 'Gender', 'personal', 'string', false],
    ['nationality', 'الجنسية', 'Nationality', 'personal', 'string', false],
    ['photo_url', 'الصورة', 'Photo', 'personal', 'string', false],
    ['hire_date', 'تاريخ التعيين', 'Hire date', 'employment', 'date', false],
    [
      'termination_date',
      'تاريخ إنهاء الخدمة',
      'Termination date',
      'employment',
      'date',
      false,
    ],
    [
      'social_security_enrolled',
      'مشترك بالضمان',
      'Social security enrolled',
      'financial',
      'boolean',
      true,
    ],
    ['bank_name', 'اسم البنك', 'Bank name', 'financial', 'string', true],
    ['bank_iban', 'رقم الآيبان', 'IBAN', 'financial', 'string', true],
    [
      'base_salary',
      'الراتب الأساسي',
      'Basic salary',
      'financial',
      'money',
      true,
    ],
  ]),
  build('hr.payroll', 'الرواتب', 'Payroll', [
    [
      'base_salary',
      'الراتب الأساسي',
      'Basic salary',
      'financial',
      'money',
      true,
    ],
    ['allowances_amount', 'البدلات', 'Allowances', 'financial', 'money', true],
    ['overtime_amount', 'الإضافي', 'Overtime', 'financial', 'money', true],
    ['bonus_amount', 'المكافآت', 'Bonuses', 'financial', 'money', true],
    [
      'attendance_deduction_amount',
      'خصم الحضور',
      'Attendance deduction',
      'financial',
      'money',
      true,
    ],
    ['penalty_amount', 'الجزاءات', 'Penalties', 'financial', 'money', true],
    ['gross_pay', 'إجمالي الراتب', 'Gross pay', 'financial', 'money', true],
    [
      'social_security_base',
      'أساس الضمان',
      'Social security base',
      'financial',
      'money',
      true,
    ],
    [
      'employee_ss',
      'ضمان الموظف',
      'Employee social security',
      'financial',
      'money',
      true,
    ],
    [
      'employer_ss',
      'ضمان صاحب العمل',
      'Employer social security',
      'financial',
      'money',
      true,
    ],
    [
      'advance_deduction_amount',
      'خصم السلف',
      'Advance deduction',
      'financial',
      'money',
      true,
    ],
    ['net_pay', 'صافي الراتب', 'Net pay', 'financial', 'money', true],
    [
      'total_earnings',
      'إجمالي المستحقات',
      'Total earnings',
      'financial',
      'money',
      true,
    ],
    [
      'total_deductions',
      'إجمالي الخصومات',
      'Total deductions',
      'financial',
      'money',
      true,
    ],
    [
      'total_gross',
      'إجمالي الرواتب',
      'Total gross',
      'financial',
      'money',
      true,
    ],
    [
      'total_employee_ss',
      'إجمالي ضمان الموظفين',
      'Total employee social security',
      'financial',
      'money',
      true,
    ],
    [
      'total_employer_ss',
      'إجمالي ضمان صاحب العمل',
      'Total employer social security',
      'financial',
      'money',
      true,
    ],
    [
      'total_advance_deductions',
      'إجمالي خصم السلف',
      'Total advance deductions',
      'financial',
      'money',
      true,
    ],
    ['total_net', 'إجمالي الصافي', 'Total net', 'financial', 'money', true],
    ['bank_name', 'اسم البنك', 'Bank name', 'financial', 'string', true],
    ['bank_iban', 'رقم الآيبان', 'IBAN', 'financial', 'string', true],
  ]),
  build('crm.customer', 'العميل', 'Customer', [
    ['name', 'الاسم', 'Name', 'personal', 'string', true],
    ['phone', 'رقم الهاتف', 'Phone', 'contact', 'string', true],
    ['email', 'البريد الإلكتروني', 'Email', 'contact', 'string', true],
    ['dob', 'تاريخ الميلاد', 'Date of birth', 'personal', 'date', true],
    ['gender', 'الجنس', 'Gender', 'personal', 'string', false],
    [
      'acquisition_source',
      'مصدر العميل',
      'Acquisition source',
      'marketing',
      'string',
      false,
    ],
    [
      'lifetime_spend',
      'إجمالي الإنفاق',
      'Lifetime spend',
      'financial',
      'money',
      true,
    ],
    [
      'lifetime_orders',
      'عدد الطلبات',
      'Lifetime orders',
      'financial',
      'number',
      false,
    ],
    [
      'blacklist_reason',
      'سبب الحظر',
      'Blacklist reason',
      'compliance',
      'string',
      true,
    ],
  ]),
  build('inv.item', 'صنف المخزون', 'Inventory item', [
    [
      'moving_avg_cost',
      'متوسط التكلفة',
      'Moving average cost',
      'financial',
      'money',
      true,
    ],
    [
      'reorder_level',
      'حد إعادة الطلب',
      'Reorder level',
      'stock',
      'number',
      false,
    ],
    [
      'reorder_qty',
      'كمية إعادة الطلب',
      'Reorder quantity',
      'stock',
      'number',
      false,
    ],
  ]),
  build('pur.supplier', 'المورد', 'Supplier', [
    ['name', 'الاسم', 'Name', 'general', 'string', false],
    [
      'tax_registration_no',
      'الرقم الضريبي',
      'Tax registration no.',
      'financial',
      'string',
      true,
    ],
    ['phone', 'رقم الهاتف', 'Phone', 'contact', 'string', true],
    ['email', 'البريد الإلكتروني', 'Email', 'contact', 'string', true],
    [
      'payment_terms_days',
      'أيام السداد',
      'Payment terms (days)',
      'financial',
      'number',
      true,
    ],
    [
      'blacklist_reason',
      'سبب الحظر',
      'Blacklist reason',
      'compliance',
      'string',
      true,
    ],
  ]),
  build('acc.account', 'حساب', 'Account', [
    ['code', 'رمز الحساب', 'Account code', 'general', 'string', false],
    ['name', 'اسم الحساب', 'Account name', 'general', 'string', false],
    [
      'cash_flow_class',
      'تصنيف التدفق النقدي',
      'Cash flow class',
      'general',
      'string',
      false,
    ],
  ]),
  build('pos.order', 'طلب نقطة البيع', 'POS order', [
    ['customer_id', 'العميل', 'Customer', 'customer', 'string', true],
    ['guests', 'عدد الضيوف', 'Guests', 'general', 'number', false],
    ['notes', 'ملاحظات', 'Notes', 'general', 'string', false],
    [
      'cancel_reason',
      'سبب الإلغاء',
      'Cancel reason',
      'general',
      'string',
      false,
    ],
    [
      'payable_total',
      'المبلغ المستحق',
      'Payable total',
      'financial',
      'money',
      true,
    ],
    [
      'refunded_total',
      'المبلغ المسترد',
      'Refunded total',
      'financial',
      'money',
      true,
    ],
    ['unit_price', 'سعر الوحدة', 'Unit price', 'financial', 'money', true],
    [
      'modifiers_total',
      'مجموع الإضافات',
      'Modifiers total',
      'financial',
      'money',
      false,
    ],
    ['discount_amount', 'الخصم', 'Discount', 'financial', 'money', true],
    ['price_delta', 'فرق السعر', 'Price delta', 'financial', 'money', false],
  ]),
  build('sec.user', 'المستخدم', 'User', [
    ['username', 'اسم المستخدم', 'Username', 'account', 'string', false],
    ['full_name', 'الاسم الكامل', 'Full name', 'personal', 'string', false],
    ['email', 'البريد الإلكتروني', 'Email', 'contact', 'string', true],
    ['phone', 'رقم الهاتف', 'Phone', 'contact', 'string', true],
    [
      'mfa_enabled',
      'التحقق بخطوتين',
      'MFA enabled',
      'account',
      'boolean',
      true,
    ],
    ['last_login_at', 'آخر دخول', 'Last login', 'account', 'date', false],
  ]),
];

export function catalogResource(code: string): CatalogResource | undefined {
  return FIELD_CATALOG.find((entry) => entry.resource === code);
}

export function catalogField(
  resource: string,
  fieldName: string,
): CatalogField | undefined {
  return catalogResource(resource)?.fields.find(
    (field) => field.field_name === fieldName,
  );
}
