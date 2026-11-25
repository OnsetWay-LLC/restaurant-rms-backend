/*
 * FR-ACC-001 — account types and their normal balance (BR-ACC-01).
 * ACC-ENT: 'other' = the type-9 tree («أخرى»); its level-4 accounts
 * choose their nature and statement when they are created.
 */
export type AccountType =
  'asset' | 'liability' | 'equity' | 'revenue' | 'expense' | 'other';

export type NormalBalance = 'debit' | 'credit';

export type FinancialStatement = 'balance_sheet' | 'income_statement';

export const ACCOUNT_TYPES: AccountType[] = [
  'asset',
  'liability',
  'equity',
  'revenue',
  'expense',
  'other',
];

export const NORMAL_BALANCES: NormalBalance[] = ['debit', 'credit'];

export const FINANCIAL_STATEMENTS: FinancialStatement[] = [
  'balance_sheet',
  'income_statement',
];

/*
 * ACC-ENT — 4 fixed levels: type (1 digit) · group (+1) · category (+2)
 * · account (+3). Posting on level 4 only.
 */
export const MAX_ACCOUNT_LEVEL = 4;

export const SUFFIX_LENGTH: Record<number, number> = { 2: 1, 3: 2, 4: 3 };

/*
 * Level-4 numbers: «أخرى» is always the last one (999). In a linked
 * copy the mother uses 001–499 and the branch 500–998.
 */
export const OTHER_SUFFIX = 999;
export const BRANCH_RANGE_START = 500;

/*
 * ACC-ENT — the three chart modes (chosen once per entity).
 */
export const BOOK_MODES = ['auto', 'semi', 'scratch'] as const;

export type BookMode = (typeof BOOK_MODES)[number];

/*
 * Posting rules: the system accounts every posting uses. In the auto /
 * semi chart they are fixed template accounts; in a scratch chart the
 * accountant maps them before the first posting.
 */
export const MAPPING_KEYS = [
  'cash_drawer',
  'cash_main',
  'card_clearing',
  'wallet_clearing',
  'delivery_app_clearing',
  'cheques_under_collection',
  'accounts_receivable',
  'employee_advances',
  'inventory_food',
  'inventory_beverage',
  'inventory_packaging',
  'inventory_in_transit',
  'input_vat',
  'accounts_payable',
  'vat_payable',
  'salaries_payable',
  'tips_payable',
  'social_security_payable',
  'gift_cards',
  'customer_deposits',
  'head_office_current',
  'retained_earnings',
  'current_year_profit',
  'opening_balances',
  'sales_food_dine_in',
  'sales_food_takeaway',
  'sales_food_delivery',
  'sales_beverage_dine_in',
  'sales_beverage_takeaway_delivery',
  'service_charge',
  'delivery_fee_income',
  'discount_promotions',
  'discount_staff',
  'discount_hospitality',
  'returns_after_shift',
  'cash_over',
  'employee_penalty_income',
  'income_tax_expense',
  'income_tax_payable',
  'cogs_food',
  'cogs_beverage',
  'cogs_packaging',
  'waste_expense',
  'inventory_adjustment',
  'staff_meals',
  'salaries_expense',
  'delivery_commission',
  'card_commission',
  'cash_short',
  'fx_gain_loss',
  /* LOY — loyalty points (2104005 · 4301004 · 4401005 · 5204001) */
  'loyalty_liability',
  'loyalty_redemption_discount',
  'loyalty_expired_income',
  'loyalty_rewards_cost',
  /* PRM — promotion cost (6302002) · SAL — bad debt write-off (6304001) */
  'promotion_expense',
  'bad_debt_expense',
  /* HR — end-of-service provision */
  'eos_expense',
  'eos_provision',
] as const;

export type MappingKey = (typeof MAPPING_KEYS)[number];

/*
 * 2105 جاري المركز exists in branch books only (the mother uses one
 * 1108 account per branch instead).
 */
export const BRANCH_ONLY_KEYS: readonly MappingKey[] = ['head_office_current'];

/*
 * Accounts of optional features: a scratch chart is not blocked from
 * posting when they are unmapped (the feature that needs one fails on
 * its own with ACCOUNT_MAPPING_MISSING).
 */
export const OPTIONAL_KEYS: readonly MappingKey[] = [
  'eos_expense',
  'eos_provision',
  'income_tax_expense',
  'income_tax_payable',
];

export function keysForBook(isMother: boolean): MappingKey[] {
  return MAPPING_KEYS.filter(
    (key) => !isMother || !BRANCH_ONLY_KEYS.includes(key),
  );
}

/*
 * The account types a system key may be mapped to (a "from scratch"
 * book chooses its own accounts): a wrong type would put the amounts on
 * the wrong side of the statements. Type «other» (9) is always allowed
 * (its nature is chosen by the owner). Discounts and returns are
 * contra-revenue: revenue or expense.
 */
export const MAPPING_KEY_TYPES: Record<MappingKey, AccountType[]> = {
  cash_drawer: ['asset'],
  cash_main: ['asset'],
  card_clearing: ['asset'],
  wallet_clearing: ['asset'],
  delivery_app_clearing: ['asset'],
  cheques_under_collection: ['asset'],
  accounts_receivable: ['asset'],
  employee_advances: ['asset'],
  inventory_food: ['asset'],
  inventory_beverage: ['asset'],
  inventory_packaging: ['asset'],
  inventory_in_transit: ['asset'],
  input_vat: ['asset'],
  accounts_payable: ['liability'],
  vat_payable: ['liability'],
  salaries_payable: ['liability'],
  tips_payable: ['liability'],
  social_security_payable: ['liability'],
  gift_cards: ['liability'],
  customer_deposits: ['liability'],
  head_office_current: ['liability'],
  retained_earnings: ['equity'],
  current_year_profit: ['equity'],
  opening_balances: ['equity'],
  sales_food_dine_in: ['revenue'],
  sales_food_takeaway: ['revenue'],
  sales_food_delivery: ['revenue'],
  sales_beverage_dine_in: ['revenue'],
  sales_beverage_takeaway_delivery: ['revenue'],
  service_charge: ['revenue'],
  delivery_fee_income: ['revenue'],
  discount_promotions: ['revenue', 'expense'],
  discount_staff: ['revenue', 'expense'],
  discount_hospitality: ['revenue', 'expense'],
  returns_after_shift: ['revenue', 'expense'],
  cash_over: ['revenue'],
  employee_penalty_income: ['revenue'],
  income_tax_expense: ['expense'],
  income_tax_payable: ['liability'],
  cogs_food: ['expense'],
  cogs_beverage: ['expense'],
  cogs_packaging: ['expense'],
  waste_expense: ['expense'],
  inventory_adjustment: ['expense'],
  staff_meals: ['expense'],
  salaries_expense: ['expense'],
  delivery_commission: ['expense'],
  card_commission: ['expense'],
  cash_short: ['expense'],
  fx_gain_loss: ['expense', 'revenue'],
  loyalty_liability: ['liability'],
  loyalty_redemption_discount: ['revenue', 'expense'],
  loyalty_expired_income: ['revenue'],
  loyalty_rewards_cost: ['expense'],
  promotion_expense: ['expense'],
  bad_debt_expense: ['expense'],
  eos_expense: ['expense'],
  eos_provision: ['liability'],
};

export const MAPPING_KEY_LABELS: Record<MappingKey, string> = {
  cash_drawer: 'Cashier box',
  cash_main: 'Main cash box',
  card_clearing: 'Card collections',
  wallet_clearing: 'E-wallets and instant transfers',
  delivery_app_clearing: 'Delivery app collections',
  cheques_under_collection: 'Cheques under collection',
  accounts_receivable: 'Customer receivables (credit sales)',
  employee_advances: 'Employee advances',
  inventory_food: 'Food inventory',
  inventory_beverage: 'Beverage inventory',
  inventory_packaging: 'Packaging inventory',
  inventory_in_transit: 'Goods in transit',
  input_vat: 'Input VAT',
  accounts_payable: 'Suppliers (supplier accounts are created beside it)',
  vat_payable: 'VAT payable',
  salaries_payable: 'Salaries payable',
  tips_payable: 'Tips payable',
  social_security_payable: 'Social security payable',
  gift_cards: 'Gift cards and vouchers',
  customer_deposits: 'Customer deposits',
  head_office_current: 'Head office current account',
  retained_earnings: 'Retained earnings',
  current_year_profit: 'Current year profit / loss',
  opening_balances: 'Opening balances',
  sales_food_dine_in: 'Food sales — dine in',
  sales_food_takeaway: 'Food sales — takeaway',
  sales_food_delivery: 'Food sales — delivery',
  sales_beverage_dine_in: 'Beverage sales — dine in',
  sales_beverage_takeaway_delivery: 'Beverage sales — takeaway and delivery',
  service_charge: 'Service charge',
  delivery_fee_income: 'Delivery fees',
  discount_promotions: 'Promotion discounts',
  discount_staff: 'Staff discounts',
  discount_hospitality: 'Management hospitality',
  returns_after_shift: 'Returns after shift close',
  cash_over: 'Cash over',
  employee_penalty_income: 'Employee penalties (income)',
  income_tax_expense: 'Income tax expense',
  income_tax_payable: 'Income tax payable',
  cogs_food: 'Cost of food sold',
  cogs_beverage: 'Cost of beverages sold',
  cogs_packaging: 'Cost of packaging',
  waste_expense: 'Waste and spoilage',
  inventory_adjustment: 'Stock count differences',
  staff_meals: 'Staff meals',
  salaries_expense: 'Salaries expense (incl. employer social security)',
  delivery_commission: 'Delivery app commissions',
  card_commission: 'Card commissions',
  cash_short: 'Cash shortage',
  fx_gain_loss: 'Exchange rate differences',
  loyalty_liability: 'Loyalty points liability',
  loyalty_redemption_discount: 'Points redemption discount',
  loyalty_expired_income: 'Expired points income',
  loyalty_rewards_cost: 'Loyalty rewards cost',
  promotion_expense: 'Promotion expense (free items)',
  bad_debt_expense: 'Bad debt expense',
  eos_expense: 'End-of-service expense',
  eos_provision: 'End-of-service provision',
};

/*
 * Stock / cost accounts per item class (inv_items.accounting_class,
 * NULL = food).
 */
export const ACCOUNTING_CLASSES = ['food', 'beverage', 'packaging'] as const;

export type AccountingClass = (typeof ACCOUNTING_CLASSES)[number];

export const INVENTORY_KEY_BY_CLASS: Record<AccountingClass, MappingKey> = {
  food: 'inventory_food',
  beverage: 'inventory_beverage',
  packaging: 'inventory_packaging',
};

export const COGS_KEY_BY_CLASS: Record<AccountingClass, MappingKey> = {
  food: 'cogs_food',
  beverage: 'cogs_beverage',
  packaging: 'cogs_packaging',
};
