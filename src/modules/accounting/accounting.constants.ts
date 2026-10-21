/*
 * FR-ACC-001 — account types and their normal balance (BR-ACC-01).
 */
export type AccountType =
  'asset' | 'liability' | 'equity' | 'revenue' | 'expense';

export type NormalBalance = 'debit' | 'credit';

export const ACCOUNT_TYPES: AccountType[] = [
  'asset',
  'liability',
  'equity',
  'revenue',
  'expense',
];

export const NORMAL_BALANCE_BY_TYPE: Record<AccountType, NormalBalance> = {
  asset: 'debit',
  liability: 'credit',
  equity: 'credit',
  revenue: 'credit',
  expense: 'debit',
};

/*
 * FR-ACC-002 — code prefix per type (1xxx assets, 2xxx liabilities…).
 */
export const CODE_PREFIX_BY_TYPE: Record<AccountType, string> = {
  asset: '1',
  liability: '2',
  equity: '3',
  revenue: '4',
  expense: '5',
};

export const MAX_ACCOUNT_LEVEL = 5;

/*
 * FR-ACC-003 — system mapping keys. The SRS gives no list; these are
 * the keys needed by the inventory, payroll and advance postings
 * (project decision).
 */
export const MAPPING_KEYS = [
  'inventory',
  'inventory_in_transit',
  'accounts_payable',
  'cogs',
  'waste_expense',
  'inventory_adjustment',
  'opening_balances',
  'retained_earnings',
  'salaries_expense',
  'salaries_payable',
  'social_security_payable',
  'employee_advances',
  /* ACC-FX: exchange differences (and conversion of mixed-currency entries) */
  'fx_gain_loss',
] as const;

export type MappingKey = (typeof MAPPING_KEYS)[number];

export const MAPPING_KEY_LABELS: Record<MappingKey, string> = {
  inventory: 'Inventory',
  inventory_in_transit: 'Goods in transit',
  accounts_payable: 'Accounts payable (suppliers)',
  cogs: 'Cost of goods sold',
  waste_expense: 'Waste expense',
  inventory_adjustment: 'Inventory adjustments / count differences',
  opening_balances: 'Opening balances',
  retained_earnings: 'Retained earnings',
  salaries_expense: 'Salaries expense (incl. employer social security)',
  salaries_payable: 'Salaries payable',
  social_security_payable: 'Social security payable',
  employee_advances: 'Employee advances (receivable)',
  fx_gain_loss: 'Exchange rate differences',
};
