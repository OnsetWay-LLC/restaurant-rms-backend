import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { ActivationGuardService } from '../../glue/activation-guard.service';
import { NumberingGlueService } from '../../glue/numbering-glue.service';
import { APP } from '../sales.constants';
import type { ResetFrequency } from '../sales.constants';

export interface SeqRow {
  last_seq: number | string;
}

export interface NumberRequest {
  series: string;
  prefix: string;
  frequency: ResetFrequency;
  branchId: string | null;
  date: string;
}

/* Z1_GLUE: the series that take their number from the central numbering settings */
const CENTRAL_DOC_TYPE: Record<string, string> = {
  INV: 'sal_invoice',
  CN: 'sal_credit_note',
  QT: 'sal_quote',
  SO: 'sal_order',
  DN: 'sal_delivery_note',
  CTR: 'sal_contract',
  'VT:RECEIPT': 'sal_receipt',
  'VT:REFUND': 'sal_payment',
};

/*
 * BR-SAL-06 — gapless numbers per (series, branch, period). The counter row
 * is locked by the upsert inside the document's own transaction, so two
 * concurrent documents get consecutive numbers and a rolled-back document
 * gives its number back.
 */
@Injectable()
export class SalNumbersService {
  constructor(
    private readonly numberingGlue: NumberingGlueService,
    private readonly activationGuard: ActivationGuardService,
  ) {}

  periodKey(frequency: ResetFrequency, date: string): string {
    if (frequency === 'yearly') return date.slice(0, 4);
    if (frequency === 'monthly') return date.slice(0, 7);

    return '';
  }

  /*
   * Z1_GLUE: a document is issued only for a branch whose SAL module is active
   * (when enforce_activation is on), and takes its number from the central
   * numbering settings (prefix / digits / reset) while numbering_central is on.
   */
  async next(trx: Knex.Transaction, input: NumberRequest): Promise<string> {
    if (input.series !== 'CUS') {
      await this.activationGuard.assert(input.branchId, 'SAL', input.date, trx);
    }

    const docType = CENTRAL_DOC_TYPE[input.series];

    if (docType) {
      return this.numberingGlue.issue(trx, docType, input.date, () =>
        this.legacyNext(trx, input),
      );
    }

    return this.legacyNext(trx, input);
  }

  private async legacyNext(
    trx: Knex.Transaction,
    input: NumberRequest,
  ): Promise<string> {
    const period = this.periodKey(input.frequency, input.date);
    const result = await trx.raw<{ rows: SeqRow[] }>(
      `
      INSERT INTO ${APP}.sal_number_sequences (series_code, branch_key, period_key, last_seq)
      VALUES (?, ?, ?, 1)
      ON CONFLICT (series_code, branch_key, period_key)
      DO UPDATE SET last_seq = ${APP}.sal_number_sequences.last_seq + 1
      RETURNING last_seq
      `,
      [input.series, input.branchId ?? 'ALL', period],
    );
    const seq = String(Number(result.rows[0]?.last_seq ?? 1)).padStart(6, '0');

    return period
      ? `${input.prefix}-${period}-${seq}`
      : `${input.prefix}-${seq}`;
  }
}
