import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  CreateSettlementDto,
  ListSettlementsQueryDto,
  MatchSettlementDto,
  SetSettledDto,
} from './dto/ses-period.dto';
import { audit, isUniqueViolation } from './ses-common';

const APP = 'app';
const DEFAULT_TOLERANCE = '0.5000';

export interface SettlementBatchRow {
  id: string;
  branch_id: string;
  payment_method: string;
  period_start: string;
  period_end: string;
  expected_amount: string;
  payments_count: number;
  settled_amount: string | null;
  fee_amount: string;
  variance_amount: string | null;
  unexplained_amount: string | null;
  tolerance_amount: string;
  status: string;
  bank_reference: string | null;
  notes: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date | null;
}

export interface SettlementMatchRow {
  id: string;
  batch_id: string;
  pos_payment_id: string;
  bank_reference: string;
  bank_statement_line_id: string | null;
  matched_amount: string;
  matched_by: string;
  matched_at: Date;
}

export interface UnmatchedPaymentRow {
  payment_id: string;
  order_id: string;
  business_date: string;
  amount: string;
  tip_amount: string;
  reference: string | null;
}

export interface SettlementDetail {
  batch: SettlementBatchRow;
  matches: SettlementMatchRow[];
  unmatched_payments: UnmatchedPaymentRow[];
  unmatched_count: number;
}

function money(value: Decimal): string {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

/*
 * FR-SES-014 (basic) — e-payment settlement reconciliation.
 * BR-SES-13: it only COMPARES. pos_payments is never written; the gap is
 * kept in variance_amount (settled − expected) and the fee the processor
 * withheld in fee_amount, so unexplained = settled + fee − expected.
 * Expected = amount + tip of the completed payments of that method in the
 * date range (order business date). No bank module exists yet:
 * bank_statement_line_id is a plain uuid reference.
 */
@Injectable()
export class SesSettlementsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async create(
    dto: CreateSettlementDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SettlementDetail> {
    assertBranchInScope(scope, dto.branch_id);

    if (dto.period_end < dto.period_start) {
      throw new UnprocessableEntityException({
        code: 'SES_SETTLEMENT_RANGE_INVALID',
        message: 'period_end cannot be before period_start.',
      });
    }

    const id = await this.db().transaction(async (trx) => {
      const totals = await trx.raw<{
        rows: { expected: string; n: string }[];
      }>(
        `SELECT COALESCE(SUM(p.amount + p.tip_amount), 0)::text AS expected,
                count(*)::text AS n
           FROM ${APP}.pos_payments p
           JOIN ${APP}.pos_orders o ON o.id = p.order_id
          WHERE p.branch_id = ? AND p.method = ? AND p.status = 'completed'
            AND o.business_date BETWEEN ?::date AND ?::date`,
        [dto.branch_id, dto.payment_method, dto.period_start, dto.period_end],
      );
      const expected = new Decimal(totals.rows[0]?.expected ?? 0);
      const count = Number(totals.rows[0]?.n ?? 0);

      if (count === 0) {
        throw new UnprocessableEntityException({
          code: 'SES_SETTLEMENT_NO_PAYMENTS',
          message:
            'There are no completed payments of this method in the range.',
        });
      }

      const [row] = await trx('ses_settlement_batches')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id,
          payment_method: dto.payment_method,
          period_start: dto.period_start,
          period_end: dto.period_end,
          expected_amount: money(expected),
          payments_count: count,
          fee_amount: money(new Decimal(dto.fee_amount ?? 0)),
          tolerance_amount: money(
            new Decimal(dto.tolerance_amount ?? DEFAULT_TOLERANCE),
          ),
          bank_reference: dto.bank_reference?.trim() || null,
          notes: dto.notes?.trim() || null,
          created_by: user.claims.sub,
        })
        .returning<SettlementBatchRow[]>('*');

      if (dto.settled_amount !== undefined) {
        await trx('ses_settlement_batches')
          .withSchema(APP)
          .where({ id: row.id })
          .update({ settled_amount: money(new Decimal(dto.settled_amount)) });
      }

      await this.recalculate(trx, row.id);

      await audit(trx, {
        branchId: dto.branch_id,
        entityType: 'settlement',
        entityId: row.id,
        eventType: 'ses.settlement.created',
        details: {
          payment_method: dto.payment_method,
          expected_amount: row.expected_amount,
        },
        actorUserId: user.claims.sub,
      });

      return row.id;
    });

    return this.getDetail(id, scope);
  }

  async list(
    query: ListSettlementsQueryDto,
    scope: DataScope,
  ): Promise<{
    items: SettlementBatchRow[];
    total: number;
    page: number;
    limit: number;
  }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const build = (): Knex.QueryBuilder => {
      const q = this.db()('ses_settlement_batches').withSchema(APP);

      if (query.branch_id) void q.where('branch_id', query.branch_id);
      if (query.status) void q.where('status', query.status);
      if (query.payment_method)
        void q.where('payment_method', query.payment_method);

      applyBranchScope(q, 'branch_id', scope);

      return q;
    };

    const items = await build()
      .select<SettlementBatchRow[]>('*')
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);
    const counted = await build().count<{ count: string }[]>('id as count');

    return { items, total: Number(counted[0]?.count ?? 0), page, limit };
  }

  async getDetail(id: string, scope: DataScope): Promise<SettlementDetail> {
    const batch = await this.requireBatch(this.db(), id);

    assertBranchInScope(scope, batch.branch_id);

    const matches = await this.db()('ses_settlement_match_lines')
      .withSchema(APP)
      .where({ batch_id: id })
      .select<SettlementMatchRow[]>('*')
      .orderBy('matched_at');

    const unmatched = await this.db().raw<{ rows: UnmatchedPaymentRow[] }>(
      `SELECT p.id AS payment_id, p.order_id, o.business_date::text AS business_date,
              p.amount::text AS amount, p.tip_amount::text AS tip_amount, p.reference
         FROM ${APP}.pos_payments p
         JOIN ${APP}.pos_orders o ON o.id = p.order_id
        WHERE p.branch_id = ? AND p.method = ? AND p.status = 'completed'
          AND o.business_date BETWEEN ?::date AND ?::date
          AND NOT EXISTS (
            SELECT 1 FROM ${APP}.ses_settlement_match_lines m
             WHERE m.pos_payment_id = p.id)
        ORDER BY o.business_date, p.created_at
        LIMIT 500`,
      [
        batch.branch_id,
        batch.payment_method,
        batch.period_start,
        batch.period_end,
      ],
    );

    return {
      batch,
      matches,
      unmatched_payments: unmatched.rows,
      unmatched_count: batch.payments_count - matches.length,
    };
  }

  async setSettled(
    id: string,
    dto: SetSettledDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SettlementDetail> {
    await this.db().transaction(async (trx) => {
      const batch = await this.lockBatch(trx, id);

      assertBranchInScope(scope, batch.branch_id);

      await trx('ses_settlement_batches')
        .withSchema(APP)
        .where({ id })
        .update({
          settled_amount: money(new Decimal(dto.settled_amount)),
          fee_amount: money(new Decimal(dto.fee_amount ?? batch.fee_amount)),
          bank_reference: dto.bank_reference?.trim() || batch.bank_reference,
          notes: dto.notes?.trim() || batch.notes,
        });

      await this.recalculate(trx, id);

      await audit(trx, {
        branchId: batch.branch_id,
        entityType: 'settlement',
        entityId: id,
        eventType: 'ses.settlement.settled_amount_set',
        details: {
          settled_amount: money(new Decimal(dto.settled_amount)),
          fee_amount: dto.fee_amount ?? batch.fee_amount,
        },
        actorUserId: user.claims.sub,
      });
    });

    return this.getDetail(id, scope);
  }

  async match(
    id: string,
    dto: MatchSettlementDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SettlementDetail> {
    try {
      await this.db().transaction(async (trx) => {
        const batch = await this.lockBatch(trx, id);

        assertBranchInScope(scope, batch.branch_id);

        const payment = await trx.raw<{
          rows: { id: string; amount: string }[];
        }>(
          `SELECT p.id, (p.amount + p.tip_amount)::text AS amount
             FROM ${APP}.pos_payments p
             JOIN ${APP}.pos_orders o ON o.id = p.order_id
            WHERE p.id = ? AND p.branch_id = ? AND p.method = ?
              AND p.status = 'completed'
              AND o.business_date BETWEEN ?::date AND ?::date`,
          [
            dto.pos_payment_id,
            batch.branch_id,
            batch.payment_method,
            batch.period_start,
            batch.period_end,
          ],
        );
        const found = payment.rows[0];

        if (!found) {
          throw new UnprocessableEntityException({
            code: 'SES_SETTLEMENT_PAYMENT_NOT_IN_BATCH',
            message:
              'The payment is not a completed payment of this batch (method, branch and date range).',
          });
        }

        await trx('ses_settlement_match_lines')
          .withSchema(APP)
          .insert({
            batch_id: id,
            pos_payment_id: found.id,
            bank_reference: dto.bank_reference.trim(),
            bank_statement_line_id: dto.bank_statement_line_id ?? null,
            matched_amount: found.amount,
            matched_by: user.claims.sub,
          });

        await this.recalculate(trx, id);

        await audit(trx, {
          branchId: batch.branch_id,
          entityType: 'settlement',
          entityId: id,
          eventType: 'ses.settlement.matched',
          details: {
            pos_payment_id: found.id,
            bank_reference: dto.bank_reference.trim(),
            matched_amount: found.amount,
          },
          actorUserId: user.claims.sub,
        });
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'SES_SETTLEMENT_ALREADY_MATCHED',
          message: 'This payment is already matched to a settlement.',
        });
      }
      throw error;
    }

    return this.getDetail(id, scope);
  }

  /* ----------------------------- helpers --------------------------- */

  /*
   * variance = settled − expected; unexplained = variance + fee. Within
   * tolerance and every payment matched → matched; within tolerance but
   * payments left → partially_matched; beyond tolerance → disputed.
   */
  private async recalculate(trx: Knex.Transaction, id: string): Promise<void> {
    const batch = await this.requireBatch(trx, id);
    const matched = await trx('ses_settlement_match_lines')
      .withSchema(APP)
      .where({ batch_id: id })
      .count<{ count: string }[]>('id as count');
    const matchedCount = Number(matched[0]?.count ?? 0);

    if (batch.settled_amount === null) {
      await trx('ses_settlement_batches').withSchema(APP).where({ id }).update({
        variance_amount: null,
        unexplained_amount: null,
        status: 'draft',
        updated_at: trx.fn.now(),
      });

      return;
    }

    const variance = new Decimal(batch.settled_amount).minus(
      batch.expected_amount,
    );
    const unexplained = variance.plus(batch.fee_amount);
    const within = unexplained.abs().lessThanOrEqualTo(batch.tolerance_amount);
    const status = !within
      ? 'disputed'
      : matchedCount >= batch.payments_count
        ? 'matched'
        : 'partially_matched';

    await trx('ses_settlement_batches')
      .withSchema(APP)
      .where({ id })
      .update({
        variance_amount: money(variance),
        unexplained_amount: money(unexplained),
        status,
        updated_at: trx.fn.now(),
      });
  }

  private async lockBatch(
    trx: Knex.Transaction,
    id: string,
  ): Promise<SettlementBatchRow> {
    const row = await trx('ses_settlement_batches')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<SettlementBatchRow[]>('*')
      .first();

    if (!row) throw this.notFound();

    return row;
  }

  private async requireBatch(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<SettlementBatchRow> {
    const row = await db('ses_settlement_batches')
      .withSchema(APP)
      .where({ id })
      .select<SettlementBatchRow[]>('*')
      .first();

    if (!row) throw this.notFound();

    return row;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'SES_SETTLEMENT_NOT_FOUND',
      message: 'Settlement batch was not found.',
    });
  }
}
