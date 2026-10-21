import type { AccountType, MappingKey } from './accounting.constants';

export interface DefaultAccount {
  code: string;
  name: string;
  type: AccountType;
  parent: string | null;
}

/*
 * The 5 roots — created in both modes (template or own chart).
 */
export const ROOT_ACCOUNTS: DefaultAccount[] = [
  { code: '1', name: 'الأصول', type: 'asset', parent: null },
  { code: '2', name: 'الخصوم', type: 'liability', parent: null },
  { code: '3', name: 'حقوق الملكية', type: 'equity', parent: null },
  { code: '4', name: 'الإيرادات', type: 'revenue', parent: null },
  { code: '5', name: 'المصروفات', type: 'expense', parent: null },
];

/*
 * Ready restaurant chart (project decision — the SRS has no template).
 * Parents are listed before their children.
 */
export const TEMPLATE_ACCOUNTS: DefaultAccount[] = [
  { code: '11', name: 'الأصول المتداولة', type: 'asset', parent: '1' },
  { code: '1101', name: 'الصندوق', type: 'asset', parent: '11' },
  { code: '1102', name: 'البنك', type: 'asset', parent: '11' },
  { code: '1103', name: 'المخزون', type: 'asset', parent: '11' },
  { code: '1104', name: 'بضاعة بالطريق', type: 'asset', parent: '11' },
  { code: '1105', name: 'سلف موظفين', type: 'asset', parent: '11' },

  { code: '21', name: 'الخصوم المتداولة', type: 'liability', parent: '2' },
  { code: '2101', name: 'ذمم موردين', type: 'liability', parent: '21' },
  {
    code: '2102',
    name: 'ضريبة مبيعات مستحقة',
    type: 'liability',
    parent: '21',
  },
  { code: '2103', name: 'رواتب مستحقة', type: 'liability', parent: '21' },
  { code: '2104', name: 'ضمان اجتماعي مستحق', type: 'liability', parent: '21' },

  { code: '31', name: 'رأس المال والأرباح', type: 'equity', parent: '3' },
  { code: '3101', name: 'رأس المال', type: 'equity', parent: '31' },
  { code: '3102', name: 'أرباح محتجزة', type: 'equity', parent: '31' },
  { code: '3103', name: 'أرصدة افتتاحية', type: 'equity', parent: '31' },

  { code: '41', name: 'إيرادات المبيعات', type: 'revenue', parent: '4' },
  { code: '4101', name: 'المبيعات', type: 'revenue', parent: '41' },

  { code: '51', name: 'تكلفة المبيعات', type: 'expense', parent: '5' },
  { code: '5101', name: 'تكلفة المبيعات', type: 'expense', parent: '51' },
  { code: '52', name: 'الهدر والفروقات', type: 'expense', parent: '5' },
  { code: '5201', name: 'مصروف هدر', type: 'expense', parent: '52' },
  { code: '5202', name: 'فروقات المخزون', type: 'expense', parent: '52' },
  { code: '5203', name: 'فروقات أسعار الصرف', type: 'expense', parent: '52' },
  { code: '53', name: 'المصاريف التشغيلية', type: 'expense', parent: '5' },
  { code: '5301', name: 'رواتب', type: 'expense', parent: '53' },
  { code: '5302', name: 'إيجار', type: 'expense', parent: '53' },
];

export const TEMPLATE_MAPPINGS: Record<MappingKey, string> = {
  inventory: '1103',
  inventory_in_transit: '1104',
  accounts_payable: '2101',
  cogs: '5101',
  waste_expense: '5201',
  inventory_adjustment: '5202',
  opening_balances: '3103',
  retained_earnings: '3102',
  salaries_expense: '5301',
  salaries_payable: '2103',
  social_security_payable: '2104',
  employee_advances: '1105',
  fx_gain_loss: '5203',
};
