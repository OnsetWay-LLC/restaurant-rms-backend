import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { AdvanceFollowupService } from './advance-followup.service';
import { AdvancesRepository } from './advances.repository';
import { AdvancesService } from './advances.service';
import type { DueInstallment } from './advances.types';

/*
 * FR-ADV-013 / FR-HRM-013 — the payroll side of advances.
 * The payroll reads the due installments while calculating and applies
 * what it actually deducted when the run is approved (idempotent per
 * run and installment).
 */
@Injectable()
export class AdvanceDeductionsService {
  constructor(
    private readonly advancesRepository: AdvancesRepository,
    private readonly advancesService: AdvancesService,
    private readonly followup: AdvanceFollowupService,
  ) {}

  listDue(
    db: Knex | Knex.Transaction,
    monthStart: string,
  ): Promise<DueInstallment[]> {
    return this.advancesRepository.listDueInstallments(db, monthStart);
  }

  async apply(
    trx: Knex.Transaction,
    payrollRunId: string,
    items: { line_id: string; amount: string }[],
    actorUserId: string,
  ): Promise<void> {
    for (const item of items) {
      const amount = new Decimal(item.amount);

      if (amount.lessThanOrEqualTo(0)) continue;

      const line = await this.advancesRepository.findLine(trx, item.line_id);

      if (!line || line.status !== 'upcoming') continue;

      const request = await this.advancesRepository.findRequest(
        trx,
        line.advance_id,
      );

      if (!request || request.status !== 'disbursed') continue;

      const take = Decimal.min(amount, new Decimal(request.remaining_balance));

      if (take.lessThanOrEqualTo(0)) continue;

      await this.advancesRepository.insertTransaction(trx, {
        advance_id: line.advance_id,
        line_id: line.id,
        amount: take.toFixed(4),
        source: 'payroll_deduction',
        payroll_run_id: payrollRunId,
        idempotency_key: `payroll:${payrollRunId}:${line.id}`,
        recorded_by: actorUserId,
      });

      const paid = new Decimal(line.paid_amount).plus(take);
      /*
       * FR-ADV-006: a "percent of salary" installment is whatever the month's
       * salary gave, so the line is closed at the amount really taken and the
       * following installments are rebuilt from the balance left.
       */
      const isPercent = request.plan_type === 'percent_salary';

      await this.advancesRepository.updateLine(trx, line.id, {
        paid_amount: paid.toFixed(4),
        ...(isPercent ? { expected_amount: paid.toFixed(4) } : {}),
        status:
          isPercent || paid.greaterThanOrEqualTo(line.expected_amount)
            ? 'paid'
            : 'upcoming',
        payroll_run_id: payrollRunId,
      });

      await this.advancesService.reduceBalance(trx, request, take);

      if (isPercent) {
        const run = await trx('hr_payroll_runs')
          .withSchema('app')
          .where({ id: payrollRunId })
          .select<{ period_month: string }[]>('period_month')
          .first();
        const base =
          run && run.period_month > line.due_month
            ? run.period_month
            : line.due_month;

        await this.followup.regenerateProjection(trx, request, base);
      }
    }
  }
}
