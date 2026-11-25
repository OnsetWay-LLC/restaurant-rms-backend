import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';

import type {
  ApproveVarianceDto,
  BlindCountDto,
  CashMovementDto,
  ListCashSessionsQueryDto,
  OpenCashSessionDto,
} from './dto/ses.dto';
import {
  audit,
  CASH_IN_REASONS,
  CASH_OUT_REASONS,
  expectedAmount,
  getPolicy,
  isUniqueViolation,
} from './ses-common';
import type {
  CashMovementRow,
  CashSessionRow,
  ShiftRow,
  VarianceRow,
} from './ses-common';
import {
  assertPeriodOpen,
  assertPeriodOpenForSession,
} from './ses-period-guard';

const APP = 'app';

export interface CountRow {
  id: string;
  cash_session_id: string;
  denomination_breakdown: unknown;
  counted_total: string;
  counted_by: string;
  counted_at: Date;
}

/*
 * FR-SES-002..006 — cash sessions, cash in / out, the blind count and the
 * variance. Every change locks the session row so the expected cash is
 * always computed on a consistent set of movements.
 */
@Injectable()
export class SesCashService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly restaurant: RestaurantService,
    private readonly posting: PostingService,
    private readonly mappings: MappingsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* --------------------------- open session ------------------------ */

  async openSession(
    shiftId: string,
    dto: OpenCashSessionDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<CashSessionRow> {
    const shift = await this.db()('ses_shifts')
      .withSchema(APP)
      .where({ id: shiftId })
      .select<ShiftRow[]>('*')
      .first();

    if (!shift) {
      throw new NotFoundException({
        code: 'SES_SHIFT_NOT_FOUND',
        message: 'Work period was not found.',
      });
    }

    assertBranchInScope(scope, shift.branch_id);

    if (shift.status !== 'open') {
      throw new ConflictException({
        code: 'SES_SHIFT_ALREADY_CLOSED',
        message: 'The work period is closed.',
      });
    }

    const profile = await this.restaurant.getProfile();

    if (
      dto.currency_code &&
      dto.currency_code.toUpperCase() !== profile.currency_code
    ) {
      throw new UnprocessableEntityException({
        code: 'SES_CURRENCY_MISMATCH',
        message: 'The currency must be the branch currency.',
      });
    }

    if (dto.client_generated_id) {
      const existing = await this.db()('ses_cash_sessions')
        .withSchema(APP)
        .where({
          terminal_id: shift.terminal_id,
          client_generated_id: dto.client_generated_id,
        })
        .select<CashSessionRow[]>('*')
        .first();

      if (existing) return existing;
    }

    try {
      return await this.db().transaction(async (trx) => {
        await assertPeriodOpen(this.db(), trx, {
          branchId: shift.branch_id,
          businessDate: shift.business_date,
          actorUserId: user.claims.sub,
          attempt: {
            entity: 'cash_session',
            clientGeneratedId: dto.client_generated_id ?? null,
            payload: { shift_id: shift.id, opening_float: dto.opening_float },
          },
        });

        const [row] = await trx('ses_cash_sessions')
          .withSchema(APP)
          .insert({
            shift_id: shift.id,
            branch_id: shift.branch_id,
            terminal_id: shift.terminal_id,
            cashier_user_id: user.claims.sub,
            opening_float: dto.opening_float,
            currency_code: profile.currency_code,
            client_generated_id: dto.client_generated_id ?? null,
          })
          .returning<CashSessionRow[]>('*');

        await audit(trx, {
          branchId: shift.branch_id,
          entityType: 'cash_session',
          entityId: row.id,
          eventType: 'ses.session.opened',
          details: { opening_float: dto.opening_float, shift_id: shift.id },
          actorUserId: user.claims.sub,
        });

        return row;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'SES_SESSION_ALREADY_OPEN',
          message: 'This terminal already has an open cash session.',
        });
      }

      throw error;
    }
  }

  /* ------------------------------ read ----------------------------- */

  async list(query: ListCashSessionsQueryDto, scope: DataScope) {
    const q = this.db()('ses_cash_sessions').withSchema(APP);

    if (query.shift_id) q.where('shift_id', query.shift_id);
    if (query.branch_id) q.where('branch_id', query.branch_id);
    if (query.status) q.where('status', query.status);
    applyBranchScope(q, 'branch_id', scope);

    const items = await q
      .select<CashSessionRow[]>('*')
      .orderBy('opened_at', 'desc')
      .limit(200);

    return { items };
  }

  /*
   * The expected cash is hidden while the session is open for people who
   * cannot see reports (the cashier counts blind).
   */
  async get(id: string, scope: DataScope, user: AuthenticatedUserContext) {
    const session = await this.requireSession(id);
    assertBranchInScope(scope, session.branch_id);

    const movements = await this.db()('ses_cash_movements')
      .withSchema(APP)
      .where({ cash_session_id: id })
      .select<CashMovementRow[]>('*')
      .orderBy('performed_at', 'asc');

    const mayRevealExpected =
      session.status !== 'open' ||
      hasPermissionForBranch(
        user.authorization.assignments,
        'ses.report.view',
        session.branch_id,
      );

    return {
      ...session,
      expected_amount: mayRevealExpected
        ? await expectedAmount(this.db(), id)
        : null,
      movements,
    };
  }

  async requireSession(
    id: string,
    db?: Knex | Knex.Transaction,
    lock = false,
  ): Promise<CashSessionRow> {
    const q = (db ?? this.db())('ses_cash_sessions')
      .withSchema(APP)
      .where({ id })
      .select<CashSessionRow[]>('*');

    if (lock) q.forUpdate();

    const row = await q.first();

    if (!row) {
      throw new NotFoundException({
        code: 'SES_SESSION_NOT_FOUND',
        message: 'Cash session was not found.',
      });
    }

    return row;
  }

  /* ----------------------------- movements ------------------------- */

  async addMovement(
    sessionId: string,
    dto: CashMovementDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<CashMovementRow> {
    const reasons =
      dto.movement_type === 'cash_in' ? CASH_IN_REASONS : CASH_OUT_REASONS;

    if (!reasons.includes(dto.reason_code)) {
      throw new UnprocessableEntityException({
        code: 'SES_REASON_INVALID',
        message: `The reason must be one of: ${reasons.join(', ')}.`,
      });
    }

    if (dto.reason_code === 'other' && !dto.reason_note?.trim()) {
      throw new UnprocessableEntityException({
        code: 'SES_REASON_NOTE_REQUIRED',
        message: 'Please explain the reason.',
      });
    }

    return this.db().transaction(async (trx) => {
      const session = await this.requireSession(sessionId, trx, true);
      assertBranchInScope(scope, session.branch_id);

      await assertPeriodOpenForSession(
        this.db(),
        trx,
        session.id,
        user.claims.sub,
        {
          entity: 'cash_movement',
          clientGeneratedId: dto.client_generated_id ?? null,
          payload: { cash_session_id: session.id, amount: dto.amount },
        },
      );

      if (session.status !== 'open') {
        throw new ConflictException({
          code: 'SES_SESSION_CLOSED',
          message: 'The cash session is closed.',
        });
      }

      if (dto.client_generated_id) {
        const existing = await trx('ses_cash_movements')
          .withSchema(APP)
          .where({
            cash_session_id: sessionId,
            client_generated_id: dto.client_generated_id,
          })
          .select<CashMovementRow[]>('*')
          .first();

        if (existing) return existing;
      }

      const policy = await getPolicy(trx, session.branch_id);
      let status = 'applied';
      let flagged = false;

      if (dto.movement_type === 'cash_in') {
        flagged = dto.amount >= Number(policy.large_cash_in_threshold);
      } else {
        const expected = Number(await expectedAmount(trx, sessionId));

        if (dto.amount > expected) {
          throw new UnprocessableEntityException({
            code: 'SES_INSUFFICIENT_CASH',
            message: 'The amount is more than the cash in the drawer.',
          });
        }

        if (dto.amount > Number(policy.payout_approval_threshold)) {
          status = 'pending_approval';
        }
      }

      const [row] = await trx('ses_cash_movements')
        .withSchema(APP)
        .insert({
          cash_session_id: sessionId,
          movement_type: dto.movement_type,
          amount: dto.amount,
          reason_code: dto.reason_code,
          reason_note: dto.reason_note?.trim() ?? null,
          status,
          flagged_for_review: flagged,
          performed_by: user.claims.sub,
          client_generated_id: dto.client_generated_id ?? null,
        })
        .returning<CashMovementRow[]>('*');

      await audit(trx, {
        branchId: session.branch_id,
        entityType: 'cash_movement',
        entityId: row.id,
        eventType: `ses.movement.${dto.movement_type}`,
        details: { amount: dto.amount, status, reason_code: dto.reason_code },
        actorUserId: user.claims.sub,
      });

      return row;
    });
  }

  async decideMovement(
    movementId: string,
    approve: boolean,
    rejectionReason: string | null,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<CashMovementRow> {
    return this.db().transaction(async (trx) => {
      const found = await trx('ses_cash_movements')
        .withSchema(APP)
        .where({ id: movementId })
        .select<CashMovementRow[]>('*')
        .first();

      if (!found) {
        throw new NotFoundException({
          code: 'SES_MOVEMENT_NOT_FOUND',
          message: 'Cash movement was not found.',
        });
      }

      /* lock the session first (same order as addMovement), then the row */
      const session = await this.requireSession(
        found.cash_session_id,
        trx,
        true,
      );
      assertBranchInScope(scope, session.branch_id);

      await assertPeriodOpenForSession(
        this.db(),
        trx,
        session.id,
        user.claims.sub,
        { entity: 'cash_movement_decision' },
      );

      const movement = await trx('ses_cash_movements')
        .withSchema(APP)
        .where({ id: movementId })
        .forUpdate()
        .select<CashMovementRow[]>('*')
        .first();

      if (!movement || movement.status !== 'pending_approval') {
        throw new ConflictException({
          code: 'SES_MOVEMENT_NOT_PENDING',
          message: 'This cash movement is not waiting for approval.',
        });
      }

      if (movement.performed_by === user.claims.sub) {
        throw new ForbiddenException({
          code: 'SES_SELF_APPROVAL_FORBIDDEN',
          message: 'Another user must decide on your cash-out.',
        });
      }

      if (session.status !== 'open') {
        throw new ConflictException({
          code: 'SES_SESSION_CLOSED',
          message: 'The cash session is closed.',
        });
      }

      if (approve) {
        const expected = Number(await expectedAmount(trx, session.id));

        if (Number(movement.amount) > expected) {
          throw new UnprocessableEntityException({
            code: 'SES_INSUFFICIENT_CASH',
            message: 'The amount is more than the cash in the drawer.',
          });
        }
      }

      const [row] = await trx('ses_cash_movements')
        .withSchema(APP)
        .where({ id: movementId })
        .update(
          approve
            ? {
                status: 'applied',
                approved_by: user.claims.sub,
                approved_at: trx.fn.now(),
                updated_at: trx.fn.now(),
              }
            : {
                status: 'rejected',
                approved_by: user.claims.sub,
                approved_at: trx.fn.now(),
                rejection_reason: rejectionReason,
                voided_at: trx.fn.now(),
                updated_at: trx.fn.now(),
              },
        )
        .returning<CashMovementRow[]>('*');

      await audit(trx, {
        branchId: session.branch_id,
        entityType: 'cash_movement',
        entityId: movementId,
        eventType: approve ? 'ses.movement.approved' : 'ses.movement.rejected',
        details: { amount: movement.amount, reason: rejectionReason },
        actorUserId: user.claims.sub,
      });

      return row;
    });
  }

  /* ---------------------------- blind count ------------------------ */

  async submitCount(
    sessionId: string,
    dto: BlindCountDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.db().transaction(async (trx) => {
      const session = await this.requireSession(sessionId, trx, true);
      assertBranchInScope(scope, session.branch_id);

      await assertPeriodOpenForSession(
        this.db(),
        trx,
        session.id,
        user.claims.sub,
        { entity: 'blind_count' },
      );

      const previous = await trx('ses_blind_counts')
        .withSchema(APP)
        .where({ cash_session_id: sessionId })
        .select<CountRow[]>('*')
        .first();

      if (previous || session.status !== 'open') {
        throw new ConflictException({
          code: previous ? 'SES_COUNT_ALREADY_CONFIRMED' : 'SES_SESSION_CLOSED',
          message: previous
            ? 'The count was already confirmed; a recount needs a supervisor.'
            : 'The cash session is closed.',
        });
      }

      const seen = new Set<number>();

      for (const line of dto.denomination_breakdown) {
        if (seen.has(line.denomination)) {
          throw new UnprocessableEntityException({
            code: 'SES_DENOMINATION_DUPLICATE',
            message: 'A denomination is listed twice.',
          });
        }

        seen.add(line.denomination);
      }

      const totalResult = await trx.raw<{ rows: { total: string }[] }>(
        `SELECT COALESCE(SUM((d.denomination)::numeric * d.count), 0)::numeric(18,4)::text AS total
           FROM jsonb_to_recordset(?::jsonb) AS d(denomination numeric, count integer)`,
        [JSON.stringify(dto.denomination_breakdown)],
      );
      const counted = totalResult.rows[0].total;

      const expected = await expectedAmount(trx, sessionId);
      const policy = await getPolicy(trx, session.branch_id);

      const varianceResult = await trx.raw<{
        rows: { v: string; flagged: boolean }[];
      }>(
        `SELECT (?::numeric - ?::numeric)::text AS v,
                abs(?::numeric - ?::numeric) > ?::numeric AS flagged`,
        [counted, expected, counted, expected, policy.threshold_amount],
      );
      const { v: varianceAmount, flagged } = varianceResult.rows[0];

      const [count] = await trx('ses_blind_counts')
        .withSchema(APP)
        .insert({
          cash_session_id: sessionId,
          denomination_breakdown: JSON.stringify(dto.denomination_breakdown),
          counted_total: counted,
          counted_by: user.claims.sub,
          client_generated_id: dto.client_generated_id ?? null,
        })
        .returning<CountRow[]>('*');

      const [variance] = await trx('ses_variances')
        .withSchema(APP)
        .insert({
          cash_session_id: sessionId,
          expected_amount: expected,
          counted_amount: counted,
          variance_amount: varianceAmount,
          threshold_amount: policy.threshold_amount,
          variance_status: flagged ? 'flagged' : 'within_tolerance',
        })
        .returning<VarianceRow[]>('*');

      await this.postDrawerVariance(
        trx,
        session,
        variance.id,
        varianceAmount,
        user.claims.sub,
      );

      const sessionStatus = flagged ? 'variance_flagged' : 'closed';

      await trx('ses_cash_sessions')
        .withSchema(APP)
        .where({ id: sessionId })
        .update({
          status: sessionStatus,
          closed_at: trx.fn.now(),
          updated_at: trx.fn.now(),
        });

      await audit(trx, {
        branchId: session.branch_id,
        entityType: 'cash_session',
        entityId: sessionId,
        eventType: flagged
          ? 'ses.session.variance_flagged'
          : 'ses.session.closed',
        details: { counted, expected, variance: varianceAmount },
        actorUserId: user.claims.sub,
      });

      return { count, variance, session_status: sessionStatus };
    });
  }

  /* ----------------------------- variance -------------------------- */

  async getVariance(sessionId: string, scope: DataScope): Promise<VarianceRow> {
    const session = await this.requireSession(sessionId);
    assertBranchInScope(scope, session.branch_id);

    const variance = await this.db()('ses_variances')
      .withSchema(APP)
      .where({ cash_session_id: sessionId })
      .select<VarianceRow[]>('*')
      .first();

    if (!variance) {
      throw new NotFoundException({
        code: 'SES_VARIANCE_NOT_FOUND',
        message: 'The drawer has not been counted yet.',
      });
    }

    return variance;
  }

  /*
   * ACC — the drawer count differs from the cash the system expected:
   * a shortage is Dr cash short / Cr cashier box; an overage is
   * Dr cashier box / Cr cash over.
   */
  private async postDrawerVariance(
    trx: Knex.Transaction,
    session: CashSessionRow,
    varianceId: string,
    varianceAmount: string,
    actorUserId: string,
  ): Promise<void> {
    const diff = new Decimal(varianceAmount);

    if (diff.isZero()) return;

    const shift = await trx('ses_shifts')
      .withSchema(APP)
      .where({ id: session.shift_id })
      .select<{ business_date: string }[]>(
        trx.raw('business_date::text AS business_date'),
      )
      .first();
    const book = session.branch_id;
    const drawer = await this.mappings.resolveAccountId(
      'cash_drawer',
      book,
      trx,
    );
    const other = await this.mappings.resolveAccountId(
      diff.lt(0) ? 'cash_short' : 'cash_over',
      book,
      trx,
    );
    const amount = diff.abs().toFixed(4);
    const description = 'فرق صندوق الكاشير';

    await this.posting.postEntry(
      trx,
      {
        entry_date:
          shift?.business_date ?? new Date().toISOString().slice(0, 10),
        entry_type: 'manual',
        description,
        source_module: 'pos',
        source_event_id: varianceId,
        amounts_in: 'branch_currency',
        lines: [
          {
            account_id: diff.lt(0) ? other : drawer,
            branch_id: book,
            debit: amount,
            description,
          },
          {
            account_id: diff.lt(0) ? drawer : other,
            branch_id: book,
            credit: amount,
            description,
          },
        ],
      },
      actorUserId,
    );
  }

  async approveVariance(
    sessionId: string,
    dto: ApproveVarianceDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<VarianceRow> {
    return this.db().transaction(async (trx) => {
      const session = await this.requireSession(sessionId, trx, true);
      assertBranchInScope(scope, session.branch_id);

      await assertPeriodOpenForSession(
        this.db(),
        trx,
        session.id,
        user.claims.sub,
        { entity: 'variance_approval' },
      );

      const variance = await trx('ses_variances')
        .withSchema(APP)
        .where({ cash_session_id: sessionId })
        .forUpdate()
        .select<VarianceRow[]>('*')
        .first();

      if (!variance || variance.variance_status !== 'flagged') {
        throw new ConflictException({
          code: 'SES_VARIANCE_NOT_FLAGGED',
          message: 'There is no flagged variance to approve on this session.',
        });
      }

      const [row] = await trx('ses_variances')
        .withSchema(APP)
        .where({ id: variance.id })
        .update({
          variance_status: 'approved',
          approved_by: user.claims.sub,
          approved_at: trx.fn.now(),
          resolution_note: dto.resolution_note.trim(),
        })
        .returning<VarianceRow[]>('*');

      await trx('ses_cash_sessions')
        .withSchema(APP)
        .where({ id: sessionId })
        .update({ status: 'reconciled', updated_at: trx.fn.now() });

      await audit(trx, {
        branchId: session.branch_id,
        entityType: 'cash_session',
        entityId: sessionId,
        eventType: 'ses.variance.approved',
        details: {
          variance_amount: variance.variance_amount,
          note: dto.resolution_note,
        },
        actorUserId: user.claims.sub,
      });

      return row;
    });
  }
}
