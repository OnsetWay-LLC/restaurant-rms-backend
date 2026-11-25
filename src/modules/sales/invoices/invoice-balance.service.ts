import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { todayYmd } from '../common/sal-money';
import { SalSettingsService } from '../common/sal-settings.service';
import { APP } from '../sales.constants';

/*
 * The only place that writes paid_amount / credited_amount /
 * collection_status of an invoice. Both columns are recomputed from the
 * live allocation and credit-note-application rows, so they cannot drift.
 *
 * Collection status (BR-SAL-04, never set by hand):
 *   paid          balance is zero
 *   written_off   balance is zero because it was written off
 *   in_collection a promise to pay still lies ahead
 *   overdue       due date passed
 *   due_soon      due within due_soon_days
 *   not_due       otherwise
 */
@Injectable()
export class InvoiceBalanceService {
  constructor(private readonly settings: SalSettingsService) {}

  /* one invoice, or every invoice when invoiceId is null (daily job) */
  async refresh(
    trx: Knex | Knex.Transaction,
    invoiceId: string | null,
  ): Promise<number> {
    const settings = await this.settings.get(trx);
    const today = todayYmd();
    const result = await trx.raw<{ rowCount: number }>(
      `
      WITH s AS (
        SELECT i.id,
               COALESCE((SELECT SUM(a.allocated_amount) FROM ${APP}.sal_payment_allocations a
                          WHERE a.invoice_id = i.id AND a.voided_at IS NULL), 0) AS paid,
               COALESCE((SELECT SUM(c.amount) FROM ${APP}.sal_credit_note_applications c
                          WHERE c.invoice_id = i.id AND c.voided_at IS NULL), 0) AS credited
          FROM ${APP}.sal_invoices i
         WHERE i.status = 'posted'
           AND (CAST(? AS uuid) IS NULL OR i.id = CAST(? AS uuid))
      )
      UPDATE ${APP}.sal_invoices i
         SET paid_amount = s.paid,
             credited_amount = s.credited,
             collection_status = CASE
               WHEN i.total_amount - s.paid - s.credited - i.written_off_amount <= 0
                 THEN CASE WHEN i.written_off_amount > 0 THEN 'written_off' ELSE 'paid' END
               WHEN EXISTS (SELECT 1 FROM ${APP}.sal_collection_activities a
                             WHERE a.invoice_id = i.id AND a.activity_type = 'promise_to_pay'
                               AND a.promised_pay_date >= CAST(? AS date))
                 THEN 'in_collection'
               WHEN i.due_date < CAST(? AS date) THEN 'overdue'
               WHEN i.due_date <= CAST(? AS date) + CAST(? AS integer) THEN 'due_soon'
               ELSE 'not_due'
             END,
             updated_at = now()
        FROM s
       WHERE s.id = i.id
         AND (i.paid_amount <> s.paid OR i.credited_amount <> s.credited
              OR i.collection_status <> CASE
               WHEN i.total_amount - s.paid - s.credited - i.written_off_amount <= 0
                 THEN CASE WHEN i.written_off_amount > 0 THEN 'written_off' ELSE 'paid' END
               WHEN EXISTS (SELECT 1 FROM ${APP}.sal_collection_activities a
                             WHERE a.invoice_id = i.id AND a.activity_type = 'promise_to_pay'
                               AND a.promised_pay_date >= CAST(? AS date))
                 THEN 'in_collection'
               WHEN i.due_date < CAST(? AS date) THEN 'overdue'
               WHEN i.due_date <= CAST(? AS date) + CAST(? AS integer) THEN 'due_soon'
               ELSE 'not_due'
             END)
      `,
      [
        invoiceId,
        invoiceId,
        today,
        today,
        today,
        settings.due_soon_days,
        today,
        today,
        today,
        settings.due_soon_days,
      ],
    );

    return result.rowCount;
  }
}
