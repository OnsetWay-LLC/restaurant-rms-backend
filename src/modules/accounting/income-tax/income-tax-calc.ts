import Decimal from 'decimal.js';

/*
 * The income tax of a period, from the accounting profit. Pure: no
 * database. The rates are the owner's / accountant's settings, never
 * constants of the code (the law and the sector decide them).
 *
 *   taxable before losses = accounting profit + add-backs − deductions
 *   loss used             = min(loss carried forward, taxable before losses)
 *   taxable profit        = taxable before losses − loss used   (never < 0)
 *   income tax            = taxable profit × income tax rate
 *   national contribution = taxable profit × contribution rate (optional)
 *   net payable           = income tax + contribution − advance payments
 *                           (negative = a credit / refund)
 */
export const ADJUSTMENT_KINDS = ['add_back', 'deduction'] as const;
export type AdjustmentKind = (typeof ADJUSTMENT_KINDS)[number];

export interface IncomeTaxAdjustment {
  kind: AdjustmentKind;
  label: string;
  amount: string;
}

export interface IncomeTaxInput {
  accounting_profit: string;
  adjustments: IncomeTaxAdjustment[];
  loss_carried_forward: string;
  advance_payments: string;
  /* percent, e.g. "20" */
  income_tax_rate: string;
  /* percent; null = none */
  national_contribution_rate: string | null;
}

export interface IncomeTaxResult {
  accounting_profit: string;
  additions_total: string;
  deductions_total: string;
  taxable_before_losses: string;
  loss_carried_forward: string;
  loss_used: string;
  taxable_profit: string;
  /* a loss of this period (taxable before losses below zero) */
  loss_for_year: string;
  /* the loss to carry to the next period */
  loss_to_carry: string;
  income_tax_rate: string;
  income_tax: string;
  national_contribution_rate: string;
  national_contribution: string;
  total_tax: string;
  advance_payments: string;
  net_payable: string;
}

const DP = 4;

function money(value: Decimal): string {
  return value.toDecimalPlaces(DP, Decimal.ROUND_HALF_UP).toFixed(DP);
}

export function computeIncomeTax(input: IncomeTaxInput): IncomeTaxResult {
  const profit = new Decimal(input.accounting_profit);
  let additions = new Decimal(0);
  let deductions = new Decimal(0);

  for (const adjustment of input.adjustments) {
    const amount = new Decimal(adjustment.amount);

    if (adjustment.kind === 'add_back') {
      additions = additions.plus(amount);
    } else {
      deductions = deductions.plus(amount);
    }
  }

  const before = profit.plus(additions).minus(deductions);
  const lossBrought = new Decimal(input.loss_carried_forward);
  const lossForYear = before.isNegative() ? before.negated() : new Decimal(0);
  const lossUsed = before.gt(0)
    ? Decimal.min(lossBrought, before)
    : new Decimal(0);
  const taxable = before.gt(0) ? before.minus(lossUsed) : new Decimal(0);
  const rate = new Decimal(input.income_tax_rate);
  const contributionRate = new Decimal(input.national_contribution_rate ?? 0);
  const tax = taxable.times(rate).div(100);
  const contribution = taxable.times(contributionRate).div(100);
  const taxRounded = new Decimal(money(tax));
  const contributionRounded = new Decimal(money(contribution));
  const total = taxRounded.plus(contributionRounded);
  const advance = new Decimal(input.advance_payments);

  return {
    accounting_profit: money(profit),
    additions_total: money(additions),
    deductions_total: money(deductions),
    taxable_before_losses: money(before),
    loss_carried_forward: money(lossBrought),
    loss_used: money(lossUsed),
    taxable_profit: money(taxable),
    loss_for_year: money(lossForYear),
    loss_to_carry: money(lossBrought.minus(lossUsed).plus(lossForYear)),
    income_tax_rate: new Decimal(input.income_tax_rate).toFixed(DP),
    income_tax: money(taxRounded),
    national_contribution_rate: contributionRate.toFixed(DP),
    national_contribution: money(contributionRounded),
    total_tax: money(total),
    advance_payments: money(advance),
    net_payable: money(total.minus(advance)),
  };
}
