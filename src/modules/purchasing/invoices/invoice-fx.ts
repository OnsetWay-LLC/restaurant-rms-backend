import Decimal from 'decimal.js';

/*
 * BR-PUR-13 — an invoice may be written in the supplier's currency. The
 * amounts are converted ONCE, at the stored rate, into the currency of
 * the book (branch); the accounting posting service then converts the
 * book currency to the restaurant ledger currency at the posting-date
 * rate (acc_fx_rate_snapshot).
 */
export function toBookCurrency(
  amount: Decimal.Value,
  rate: Decimal.Value,
): Decimal {
  return new Decimal(amount)
    .times(rate)
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
}

/*
 * Realized exchange difference of a payment: what the invoice carried in
 * the book currency (at its own rate) minus what the settlement really
 * cost (at the payment rate). Positive = gain.
 */
export function realizedFxDifference(
  carrying: Decimal.Value,
  invoiceRate: Decimal.Value,
  settlementRate: Decimal.Value,
): { cash_paid: Decimal; difference: Decimal } {
  const foreign = new Decimal(carrying).dividedBy(invoiceRate);
  const cashPaid = foreign
    .times(settlementRate)
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

  return {
    cash_paid: cashPaid,
    difference: new Decimal(carrying).minus(cashPaid),
  };
}

export interface InvoiceFx {
  currency_code: string;
  exchange_rate: string;
  exchange_rate_date: string;
  stale: boolean;
  original_declared_total: string | null;
}
