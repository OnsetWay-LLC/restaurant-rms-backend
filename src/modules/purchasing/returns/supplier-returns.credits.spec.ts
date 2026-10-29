/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call */
import Decimal from 'decimal.js';

import { SupplierReturnsService } from './supplier-returns.service';

interface Inv {
  id: string;
  total: string;
  paid_amount: string;
  credited_amount: string;
}

/*
 * Return of invoiced goods → supplier credit on the invoice sub-ledger
 * (pur_invoices.credited_amount / pur_invoice_credits). Unit test of
 * the allocation only: no database.
 */
function run(invoices: Inv[], amount: string) {
  const credits: { invoice_id: string | null; amount: string }[] = [];
  const repository = {
    findInvoicesOfReceiptLine: () => Promise.resolve(invoices),
    addInvoiceCredit: (
      _trx: unknown,
      data: { invoice_id: string | null; amount: string },
    ) => {
      credits.push(data);

      if (data.invoice_id) {
        const invoice = invoices.find((i) => i.id === data.invoice_id)!;

        invoice.credited_amount = new Decimal(invoice.credited_amount)
          .plus(data.amount)
          .toFixed(4);
      }

      return Promise.resolve();
    },
  };
  const service: any = Object.create(SupplierReturnsService.prototype);

  service.repository = repository;

  return (
    service.applyInvoiceCredits(
      {},
      'supplier',
      null,
      'return',
      new Map([['line', new Decimal(amount)]]),
      'user',
    ) as Promise<Decimal>
  ).then((unapplied) => ({ credits, unapplied }));
}

describe('SupplierReturnsService.applyInvoiceCredits', () => {
  it('applies the whole credit to an unpaid invoice', async () => {
    const { credits, unapplied } = await run(
      [{ id: 'A', total: '116', paid_amount: '0', credited_amount: '0' }],
      '58',
    );

    expect(credits).toEqual([
      {
        supplier_id: 'supplier',
        invoice_id: 'A',
        return_id: 'return',
        amount: '58.0000',
        created_by: 'user',
      },
    ]);
    expect(unapplied.isZero()).toBe(true);
  });

  it('keeps the credit unapplied when the invoice is fully paid', async () => {
    const { credits, unapplied } = await run(
      [{ id: 'A', total: '116', paid_amount: '116', credited_amount: '0' }],
      '58',
    );

    expect(credits).toHaveLength(1);
    expect(credits[0].invoice_id).toBeNull();
    expect(unapplied.toFixed(4)).toBe('58.0000');
  });

  it('splits between the open amount and an unapplied credit', async () => {
    const { credits, unapplied } = await run(
      [{ id: 'A', total: '116', paid_amount: '100', credited_amount: '0' }],
      '58',
    );

    expect(credits.map((c) => [c.invoice_id, c.amount])).toEqual([
      ['A', '16.0000'],
      [null, '42.0000'],
    ]);
    expect(unapplied.toFixed(4)).toBe('42.0000');
  });

  it('spreads over several invoices of the same receipt line', async () => {
    const { credits } = await run(
      [
        { id: 'A', total: '50', paid_amount: '0', credited_amount: '0' },
        { id: 'B', total: '50', paid_amount: '0', credited_amount: '0' },
      ],
      '70',
    );

    expect(credits.map((c) => [c.invoice_id, c.amount])).toEqual([
      ['A', '50.0000'],
      ['B', '20.0000'],
    ]);
  });
});
