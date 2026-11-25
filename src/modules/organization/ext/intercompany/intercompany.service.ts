import { createHash } from 'node:crypto';

import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../../auth/authenticated-user.types';
import {
  assertBranchInScope,
  isBranchInScope,
} from '../../../../auth/authorization/data-scope';
import type { DataScope } from '../../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../../database/database.service';
import { JournalEntriesService } from '../../../accounting/journal-entries/journal-entries.service';
import { PostingService } from '../../../accounting/journal-entries/posting.service';
import { OrgAuditService } from '../common/org-audit.service';
import { OrgNotifyService } from '../common/org-notify.service';
import {
  APP,
  assertIsoDay,
  dec4,
  errorInfo,
  pgCode,
  requireActiveBranch,
  requireBranch,
  requireText,
  restaurantToday,
} from '../common/org.util';
import type {
  CreateIntercompanyDto,
  ListIntercompanyQueryDto,
  ListReconciliationsQueryDto,
  ResolveReconciliationDto,
  ReverseIntercompanyDto,
  RunReconciliationDto,
} from '../dto/org-ext.dto';
import { OrgSettingsService } from '../settings/org-settings.service';

export interface IntercompanyView {
  id: string;
  idempotency_key: string;
  from_branch_id: string;
  from_branch_name: string;
  to_branch_id: string;
  to_branch_name: string;
  amount: string;
  currency_code: string;
  transaction_type: string;
  from_account_id: string;
  to_account_id: string;
  entry_date: string;
  description: string | null;
  status: string;
  posted_journal_entry_id: string | null;
  error_code: string | null;
  error_message: string | null;
  reversal_reason: string | null;
  created_by: string;
  created_at: Date;
  posted_at: Date | null;
}

export interface IntercompanyPage {
  data: IntercompanyView[];
  total: number;
  limit: number;
  offset: number;
}

export interface ReconciliationView {
  id: string;
  branch_a_id: string;
  branch_a_name: string;
  branch_b_id: string;
  branch_b_name: string;
  period_start: string;
  period_end: string;
  due_from_balance: string;
  due_to_balance: string;
  variance_amount: string;
  posted_count: number;
  unposted_count: number;
  variance_source: unknown;
  status: string;
  resolution_reason: string | null;
  adjustment_entry_id: string | null;
  resolved_by: string | null;
  resolved_at: Date | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface ReconciliationRunResult {
  period_start: string;
  period_end: string;
  pairs: number;
  reconciled: number;
  variance_flagged: number;
  data: ReconciliationView[];
}

export interface ReconciliationPage {
  data: ReconciliationView[];
  total: number;
  limit: number;
  offset: number;
}

interface AccountCheckRow {
  id: string;
  book_branch_id: string;
  is_active: boolean;
  is_postable: boolean;
}

interface TxLedgerRow {
  id: string;
  from_branch_id: string;
  to_branch_id: string;
  status: string;
  from_side: string | null;
  to_side: string | null;
}

interface PairAccumulator {
  a: string;
  b: string;
  due_from: Decimal;
  due_to: Decimal;
  posted: number;
  unposted_ids: string[];
  missing_side_ids: string[];
}

const TX_COLUMNS = [
  't.id',
  't.idempotency_key',
  't.from_branch_id',
  'fb.name as from_branch_name',
  't.to_branch_id',
  'tb.name as to_branch_name',
  't.amount',
  't.currency_code',
  't.transaction_type',
  't.from_account_id',
  't.to_account_id',
  't.entry_date',
  't.description',
  't.status',
  't.posted_journal_entry_id',
  't.error_code',
  't.error_message',
  't.reversal_reason',
  't.created_by',
  't.created_at',
  't.posted_at',
];

const REC_COLUMNS = [
  'r.id',
  'r.branch_a_id',
  'a.name as branch_a_name',
  'r.branch_b_id',
  'b.name as branch_b_name',
  'r.period_start',
  'r.period_end',
  'r.due_from_balance',
  'r.due_to_balance',
  'r.variance_amount',
  'r.posted_count',
  'r.unposted_count',
  'r.variance_source',
  'r.status',
  'r.resolution_reason',
  'r.adjustment_entry_id',
  'r.resolved_by',
  'r.resolved_at',
  'r.created_at',
  'r.updated_at',
];

const SOURCE_MODULE = 'org_ic';

function parseAmount(raw: string): Decimal {
  let amount: Decimal;

  try {
    amount = new Decimal(raw.trim());
  } catch {
    throw new UnprocessableEntityException({
      code: 'INVALID_AMOUNT',
      message: 'The amount is not a number.',
    });
  }

  if (!amount.isFinite() || amount.lte(0)) {
    throw new UnprocessableEntityException({
      code: 'INVALID_AMOUNT',
      message: 'The amount must be greater than zero.',
    });
  }

  if (amount.decimalPlaces() > 4) {
    throw new UnprocessableEntityException({
      code: 'INVALID_AMOUNT',
      message: 'The amount allows at most 4 decimal places.',
    });
  }

  return amount;
}

/*
 * FR-ORG-012 / FR-ORG-013 / BR-ORG-09..11 - Due-To / Due-From between two
 * branches of the same restaurant.
 *
 * One transaction becomes ONE balanced journal entry that touches the
 * books of both branches (debit the receiver's account, credit the giver's
 * account). The posting service splits it per book and closes each book on
 * its current account with the head office (2105 / 1108), all inside one
 * database transaction: if either side fails nothing is written, which is
 * the atomic Rollback of BR-ORG-09. The attempt stays in the table as
 * `failed` with the error.
 */
@Injectable()
export class IntercompanyService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: OrgAuditService,
    private readonly notify: OrgNotifyService,
    private readonly settings: OrgSettingsService,
    private readonly posting: PostingService,
    private readonly journals: JournalEntriesService,
  ) {}

  /* ---------------------------- transactions -------------------------- */

  async create(
    dto: CreateIntercompanyDto,
    idempotencyKey: string | undefined,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<IntercompanyView> {
    const key = (idempotencyKey ?? '').trim();

    if (key.length === 0 || key.length > 100) {
      throw new UnprocessableEntityException({
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'The Idempotency-Key header is required (1-100 characters).',
      });
    }

    const amount = parseAmount(dto.amount);
    const knex = this.databaseService.getConnection();
    const today = await restaurantToday(knex);
    const entryDate = dto.entry_date ?? today;

    assertIsoDay(entryDate, 'entry_date');

    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          dto.from_branch_id,
          dto.to_branch_id,
          amount.toFixed(4),
          dto.transaction_type,
          dto.from_account_id,
          dto.to_account_id,
          (dto.currency_code ?? '').toUpperCase(),
          entryDate,
          dto.description ?? '',
        ]),
      )
      .digest('hex');
    const replay = await this.replayOf(key, fingerprint);

    if (replay) return replay;

    if (dto.from_branch_id === dto.to_branch_id) {
      throw new UnprocessableEntityException({
        code: 'INTERCOMPANY_SAME_BRANCH',
        message: 'The two branches must be different.',
      });
    }

    assertBranchInScope(scope, dto.from_branch_id);

    const from = requireActiveBranch(
      await requireBranch(knex, dto.from_branch_id),
    );
    const to = requireActiveBranch(await requireBranch(knex, dto.to_branch_id));
    const currency = (dto.currency_code ?? from.currency_code).toUpperCase();

    if (
      from.currency_code.toUpperCase() !== currency ||
      to.currency_code.toUpperCase() !== currency
    ) {
      throw new UnprocessableEntityException({
        code: 'INTERCOMPANY_CURRENCY_MISMATCH',
        message:
          'Both branches must use the transaction currency (cross-currency transfers are not supported yet).',
        currency_code: currency,
        from_currency: from.currency_code,
        to_currency: to.currency_code,
      });
    }

    await this.assertAccount(knex, dto.from_account_id, from.id, 'from');
    await this.assertAccount(knex, dto.to_account_id, to.id, 'to');

    let id: string;

    try {
      const [row] = await knex('org_intercompany_transactions')
        .withSchema(APP)
        .insert({
          idempotency_key: key,
          request_hash: fingerprint,
          from_branch_id: from.id,
          to_branch_id: to.id,
          amount: amount.toFixed(4),
          currency_code: currency,
          transaction_type: dto.transaction_type,
          from_account_id: dto.from_account_id,
          to_account_id: dto.to_account_id,
          entry_date: entryDate,
          description: dto.description?.trim() || null,
          created_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');

      id = row.id;
    } catch (error) {
      if (pgCode(error) === '23505') {
        const raced = await this.replayOf(key, fingerprint);

        if (raced) return raced;
      }

      throw error;
    }

    await this.post(id, user);

    return this.get(id, scope);
  }

  async retry(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<IntercompanyView> {
    const tx = await this.get(id, scope);

    if (tx.status !== 'failed') {
      throw new ConflictException({
        code: 'INTERCOMPANY_NOT_FAILED',
        message: 'Only a failed transaction can be retried.',
      });
    }

    assertBranchInScope(scope, tx.from_branch_id);

    await this.databaseService
      .getConnection()('org_intercompany_transactions')
      .withSchema(APP)
      .where({ id, status: 'failed' })
      .update({
        status: 'pending_posting',
        error_code: null,
        error_message: null,
      });

    await this.post(id, user);

    return this.get(id, scope);
  }

  async reverse(
    id: string,
    dto: ReverseIntercompanyDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<IntercompanyView> {
    const reason = requireText(
      dto.reason,
      'REVERSAL_REASON_REQUIRED',
      'A reason is required to reverse the transaction.',
    );
    const tx = await this.get(id, scope);

    if (tx.status !== 'posted' || !tx.posted_journal_entry_id) {
      throw new ConflictException({
        code: 'INTERCOMPANY_NOT_POSTED',
        message: 'Only a posted transaction can be reversed.',
      });
    }

    assertBranchInScope(scope, tx.from_branch_id);

    /* reverses the entry of every book of the operation */
    await this.journals.reverseEntry(
      tx.posted_journal_entry_id,
      { reason },
      user,
    );

    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      await trx('org_intercompany_transactions')
        .withSchema(APP)
        .where({ id })
        .update({ status: 'reversed', reversal_reason: reason });

      await this.audit.record(trx, {
        entity: 'intercompany',
        entityId: id,
        eventType: 'intercompany_transaction_reversed',
        branchId: tx.from_branch_id,
        reason,
        actorUserId: user.claims.sub,
      });
    });

    return this.get(id, scope);
  }

  async list(
    query: ListIntercompanyQueryDto,
    scope: DataScope,
  ): Promise<IntercompanyPage> {
    const knex = this.databaseService.getConnection();
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;

    if (query.from) assertIsoDay(query.from, 'from');

    if (query.to) assertIsoDay(query.to, 'to');

    const base = (): Knex.QueryBuilder => {
      const builder = this.txQuery(knex);

      this.applyPairScope(builder, scope);

      if (query.branch_id) {
        builder.where((inner) => {
          void inner
            .where('t.from_branch_id', query.branch_id as string)
            .orWhere('t.to_branch_id', query.branch_id as string);
        });
      }

      if (query.status) builder.where('t.status', query.status);

      if (query.from) builder.where('t.entry_date', '>=', query.from);

      if (query.to) builder.where('t.entry_date', '<=', query.to);

      return builder;
    };
    const totalRows = await base().count<{ count: string }[]>('t.id as count');
    const data = await base()
      .select<IntercompanyView[]>(TX_COLUMNS)
      .orderBy('t.created_at', 'desc')
      .limit(limit)
      .offset(offset);

    return { data, total: Number(totalRows[0]?.count ?? 0), limit, offset };
  }

  async get(id: string, scope: DataScope): Promise<IntercompanyView> {
    const row = await this.txQuery(this.databaseService.getConnection())
      .select<IntercompanyView[]>(TX_COLUMNS)
      .where('t.id', id)
      .first();

    if (
      !row ||
      (!isBranchInScope(scope, row.from_branch_id) &&
        !isBranchInScope(scope, row.to_branch_id))
    ) {
      throw new NotFoundException({
        code: 'INTERCOMPANY_NOT_FOUND',
        message: 'Intercompany transaction was not found.',
      });
    }

    return row;
  }

  /* ---------------------------- reconciliation ------------------------ */

  runReconciliation(
    dto: RunReconciliationDto,
    idempotencyKey: string | undefined,
    actorUserId: string,
    scope: DataScope,
  ): Promise<ReconciliationRunResult> {
    const key = (idempotencyKey ?? '').trim();

    if (key.length === 0 || key.length > 100) {
      throw new UnprocessableEntityException({
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'The Idempotency-Key header is required (1-100 characters).',
      });
    }

    return this.reconcile(
      dto.period_start,
      dto.period_end,
      dto.branch_ids ?? null,
      key,
      actorUserId,
      scope,
    );
  }

  /*
   * The comparison per branch pair for a period. Ledger evidence, not the
   * transaction table: each posted transaction is looked up as the journal
   * entry in the giver's book (its Due-From side) and in the receiver's
   * book (its Due-To side). A reversed or missing side shows up as a
   * variance. Re-running the same period recomputes the same rows
   * (natural key), so it is idempotent; a pair already resolved by hand
   * stays resolved while its variance is unchanged.
   */
  async reconcile(
    periodStart: string,
    periodEnd: string,
    branchIds: string[] | null,
    runKey: string,
    actorUserId: string | null,
    scope: DataScope | null,
  ): Promise<ReconciliationRunResult> {
    assertIsoDay(periodStart, 'period_start');
    assertIsoDay(periodEnd, 'period_end');

    if (periodEnd < periodStart) {
      throw new UnprocessableEntityException({
        code: 'INVALID_PERIOD',
        message: 'period_end cannot be before period_start.',
      });
    }

    const knex = this.databaseService.getConnection();
    const settings = await this.settings.get();
    const tolerance = new Decimal(settings.ic_variance_tolerance);
    const result = await knex.raw<{ rows: TxLedgerRow[] }>(
      `SELECT t.id, t.from_branch_id, t.to_branch_id, t.status,
              (SELECT e.total_debit::text
                 FROM ${APP}.acc_journal_entries e
                WHERE e.source_module = ? AND e.source_event_id = t.id::text
                  AND e.book_branch_id = t.from_branch_id
                  AND e.status = 'posted'
                LIMIT 1) AS from_side,
              (SELECT e.total_credit::text
                 FROM ${APP}.acc_journal_entries e
                WHERE e.source_module = ? AND e.source_event_id = t.id::text
                  AND e.book_branch_id = t.to_branch_id
                  AND e.status = 'posted'
                LIMIT 1) AS to_side
         FROM ${APP}.org_intercompany_transactions t
        WHERE t.entry_date >= ? AND t.entry_date <= ?
          AND t.status IN ('posted', 'pending_posting', 'failed')`,
      [SOURCE_MODULE, SOURCE_MODULE, periodStart, periodEnd],
    );
    const pairs = new Map<string, PairAccumulator>();

    for (const row of result.rows) {
      if (
        branchIds &&
        !branchIds.includes(row.from_branch_id) &&
        !branchIds.includes(row.to_branch_id)
      ) {
        continue;
      }

      if (
        scope &&
        !isBranchInScope(scope, row.from_branch_id) &&
        !isBranchInScope(scope, row.to_branch_id)
      ) {
        continue;
      }

      const a =
        row.from_branch_id < row.to_branch_id
          ? row.from_branch_id
          : row.to_branch_id;
      const b =
        a === row.from_branch_id ? row.to_branch_id : row.from_branch_id;
      const pairKey = `${a}|${b}`;
      let pair = pairs.get(pairKey);

      if (!pair) {
        pair = {
          a,
          b,
          due_from: new Decimal(0),
          due_to: new Decimal(0),
          posted: 0,
          unposted_ids: [],
          missing_side_ids: [],
        };
        pairs.set(pairKey, pair);
      }

      if (row.status !== 'posted') {
        pair.unposted_ids.push(row.id);
        continue;
      }

      pair.posted += 1;

      if (row.from_side === null || row.to_side === null) {
        pair.missing_side_ids.push(row.id);
      }

      const fromSide = new Decimal(row.from_side ?? 0);
      const toSide = new Decimal(row.to_side ?? 0);

      if (row.from_branch_id === a) {
        pair.due_from = pair.due_from.plus(fromSide);
        pair.due_to = pair.due_to.plus(toSide);
      } else {
        pair.due_from = pair.due_from.minus(toSide);
        pair.due_to = pair.due_to.minus(fromSide);
      }
    }

    const ids: string[] = [];
    let flagged = 0;

    await knex.transaction(async (trx) => {
      for (const pair of pairs.values()) {
        const variance = pair.due_from.minus(pair.due_to);
        const needsReview =
          variance.abs().gt(tolerance) ||
          pair.unposted_ids.length > 0 ||
          pair.missing_side_ids.length > 0;
        const existing = await trx('org_intercompany_reconciliations')
          .withSchema(APP)
          .select<{ id: string; status: string; variance_amount: string }[]>(
            'id',
            'status',
            'variance_amount',
          )
          .where({
            branch_a_id: pair.a,
            branch_b_id: pair.b,
            period_start: periodStart,
            period_end: periodEnd,
          })
          .first();

        if (
          existing &&
          existing.status === 'resolved' &&
          new Decimal(existing.variance_amount).eq(variance)
        ) {
          ids.push(existing.id);
          continue;
        }

        const status = needsReview ? 'variance_flagged' : 'reconciled';

        if (needsReview) flagged += 1;

        const values = {
          due_from_balance: dec4(pair.due_from),
          due_to_balance: dec4(pair.due_to),
          variance_amount: dec4(variance),
          posted_count: pair.posted,
          unposted_count: pair.unposted_ids.length,
          variance_source: JSON.stringify({
            unposted_transaction_ids: pair.unposted_ids,
            missing_side_transaction_ids: pair.missing_side_ids,
            note:
              variance.isZero() && !needsReview
                ? null
                : 'A reversed or missing journal entry on one side, or a transaction that is not posted.',
          }),
          status,
          last_run_key: runKey,
          resolution_reason: null,
          adjustment_entry_id: null,
          resolved_by: null,
          resolved_at: null,
          updated_at: trx.fn.now(),
        };
        const [row] = await trx('org_intercompany_reconciliations')
          .withSchema(APP)
          .insert({
            branch_a_id: pair.a,
            branch_b_id: pair.b,
            period_start: periodStart,
            period_end: periodEnd,
            created_by: actorUserId,
            ...values,
          })
          .onConflict([
            'branch_a_id',
            'branch_b_id',
            'period_start',
            'period_end',
          ])
          .merge(values)
          .returning<{ id: string }[]>('id');

        ids.push(row.id);
      }

      await this.audit.record(trx, {
        entity: 'intercompany_reconciliation',
        eventType: 'intercompany_reconciled',
        after: {
          period_start: periodStart,
          period_end: periodEnd,
          pairs: pairs.size,
          variance_flagged: flagged,
          run_key: runKey,
        },
        actorUserId,
      });
    });

    if (flagged > 0) {
      await this.notify.send({
        type: 'org.intercompany.variance',
        params: { period_start: periodStart, period_end: periodEnd, flagged },
        permissionCodes: ['org.intercompany.reconcile'],
        dedupeKey: `org-ic-var-${periodStart}-${periodEnd}-${flagged}`,
      });
    }

    const data =
      ids.length === 0
        ? []
        : await this.recQuery(knex)
            .select<ReconciliationView[]>(REC_COLUMNS)
            .whereIn('r.id', ids)
            .orderBy('r.status', 'asc');

    return {
      period_start: periodStart,
      period_end: periodEnd,
      pairs: pairs.size,
      reconciled: data.filter((row) => row.status !== 'variance_flagged')
        .length,
      variance_flagged: flagged,
      data,
    };
  }

  async resolveReconciliation(
    id: string,
    dto: ResolveReconciliationDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<ReconciliationView> {
    const reason = requireText(
      dto.reason,
      'RESOLUTION_REASON_REQUIRED',
      'A documented reason is required to settle a variance by hand.',
    );
    const before = await this.getReconciliation(id, scope);

    if (before.status !== 'variance_flagged') {
      throw new ConflictException({
        code: 'RECONCILIATION_NOT_FLAGGED',
        message: 'Only a flagged variance can be resolved.',
      });
    }

    const knex = this.databaseService.getConnection();

    if (dto.adjustment_entry_id) {
      const entry = await knex('acc_journal_entries')
        .withSchema(APP)
        .select('id')
        .where({ id: dto.adjustment_entry_id })
        .first<{ id: string }>();

      if (!entry) {
        throw new UnprocessableEntityException({
          code: 'ADJUSTMENT_ENTRY_NOT_FOUND',
          message: 'The adjustment journal entry does not exist.',
        });
      }
    }

    await knex.transaction(async (trx) => {
      const changed = await trx('org_intercompany_reconciliations')
        .withSchema(APP)
        .where({ id, status: 'variance_flagged' })
        .update({
          status: 'resolved',
          resolution_reason: reason,
          adjustment_entry_id: dto.adjustment_entry_id ?? null,
          resolved_by: actorUserId,
          resolved_at: trx.fn.now(),
          updated_at: trx.fn.now(),
        });

      if (changed === 0) {
        throw new ConflictException({
          code: 'RECONCILIATION_NOT_FLAGGED',
          message: 'Only a flagged variance can be resolved.',
        });
      }

      await this.audit.record(trx, {
        entity: 'intercompany_reconciliation',
        entityId: id,
        eventType: 'intercompany_reconciled',
        branchId: before.branch_a_id,
        before: {
          status: before.status,
          variance_amount: before.variance_amount,
        },
        after: {
          status: 'resolved',
          adjustment_entry_id: dto.adjustment_entry_id ?? null,
        },
        reason,
        actorUserId,
      });
    });

    return this.getReconciliation(id, scope);
  }

  async listReconciliations(
    query: ListReconciliationsQueryDto,
    scope: DataScope,
  ): Promise<ReconciliationPage> {
    const knex = this.databaseService.getConnection();
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const base = (): Knex.QueryBuilder => {
      const builder = this.recQuery(knex);

      if (!scope.all_branches) {
        builder.where((inner) => {
          void inner
            .whereIn('r.branch_a_id', scope.branch_ids)
            .orWhereIn('r.branch_b_id', scope.branch_ids);
        });
      }

      if (query.status) builder.where('r.status', query.status);

      if (query.branch_id) {
        builder.where((inner) => {
          void inner
            .where('r.branch_a_id', query.branch_id as string)
            .orWhere('r.branch_b_id', query.branch_id as string);
        });
      }

      if (query.from) builder.where('r.period_start', '>=', query.from);

      if (query.to) builder.where('r.period_end', '<=', query.to);

      return builder;
    };
    const totalRows = await base().count<{ count: string }[]>('r.id as count');
    const data = await base()
      .select<ReconciliationView[]>(REC_COLUMNS)
      .orderBy('r.period_end', 'desc')
      .orderBy('r.status', 'asc')
      .limit(limit)
      .offset(offset);

    return { data, total: Number(totalRows[0]?.count ?? 0), limit, offset };
  }

  async getReconciliation(
    id: string,
    scope: DataScope,
  ): Promise<ReconciliationView> {
    const row = await this.recQuery(this.databaseService.getConnection())
      .select<ReconciliationView[]>(REC_COLUMNS)
      .where('r.id', id)
      .first();

    if (
      !row ||
      (!isBranchInScope(scope, row.branch_a_id) &&
        !isBranchInScope(scope, row.branch_b_id))
    ) {
      throw new NotFoundException({
        code: 'RECONCILIATION_NOT_FOUND',
        message: 'Reconciliation record was not found.',
      });
    }

    return row;
  }

  /* ------------------------------- helpers ----------------------------- */

  private async post(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    const knex = this.databaseService.getConnection();
    const tx = await knex('org_intercompany_transactions')
      .withSchema(APP)
      .select<
        {
          id: string;
          from_branch_id: string;
          to_branch_id: string;
          from_account_id: string;
          to_account_id: string;
          amount: string;
          entry_date: string;
          description: string | null;
          transaction_type: string;
        }[]
      >(
        'id',
        'from_branch_id',
        'to_branch_id',
        'from_account_id',
        'to_account_id',
        'amount',
        'entry_date',
        'description',
        'transaction_type',
      )
      .where({ id })
      .first();

    if (!tx) return;

    const actorUserId = user.claims.sub;

    try {
      await knex.transaction(async (trx) => {
        const entry = await this.posting.postEntry(
          trx,
          {
            entry_date: tx.entry_date,
            entry_type: 'manual',
            description:
              tx.description ?? `Intercompany ${tx.transaction_type}`,
            source_module: SOURCE_MODULE,
            source_event_id: tx.id,
            amounts_in: 'branch_currency',
            lines: [
              {
                account_id: tx.to_account_id,
                branch_id: tx.to_branch_id,
                debit: tx.amount,
                description: 'Intercompany - received',
              },
              {
                account_id: tx.from_account_id,
                branch_id: tx.from_branch_id,
                credit: tx.amount,
                description: 'Intercompany - given',
              },
            ],
          },
          actorUserId,
        );

        await trx('org_intercompany_transactions')
          .withSchema(APP)
          .where({ id })
          .update({
            status: 'posted',
            posted_journal_entry_id: entry.id,
            posted_at: trx.fn.now(),
            error_code: null,
            error_message: null,
          });

        await this.audit.record(trx, {
          entity: 'intercompany',
          entityId: id,
          eventType: 'intercompany_transaction_posted',
          branchId: tx.from_branch_id,
          after: { amount: tx.amount, journal_entry_id: entry.id },
          actorUserId,
        });
      });
    } catch (error) {
      const info = errorInfo(error);

      await knex.transaction(async (trx) => {
        await trx('org_intercompany_transactions')
          .withSchema(APP)
          .where({ id })
          .update({
            status: 'failed',
            error_code: info.code.slice(0, 80),
            error_message: info.message,
          });

        await this.audit.record(trx, {
          entity: 'intercompany',
          entityId: id,
          eventType: 'intercompany_transaction_failed',
          branchId: tx.from_branch_id,
          after: { error_code: info.code, error_message: info.message },
          actorUserId,
        });
      });

      throw new UnprocessableEntityException({
        code: 'INTERCOMPANY_POSTING_FAILED',
        message: `Posting failed and nothing was written: ${info.message}`,
        transaction_id: id,
        cause_code: info.code,
      });
    }
  }

  private async replayOf(
    key: string,
    fingerprint: string,
  ): Promise<IntercompanyView | null> {
    const knex = this.databaseService.getConnection();
    const existing = await knex('org_intercompany_transactions')
      .withSchema(APP)
      .select<{ id: string; request_hash: string }[]>('id', 'request_hash')
      .where({ idempotency_key: key })
      .first();

    if (!existing) return null;

    if (existing.request_hash !== fingerprint) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'This Idempotency-Key was used for a different request.',
      });
    }

    const row = await this.txQuery(knex)
      .select<IntercompanyView[]>(TX_COLUMNS)
      .where('t.id', existing.id)
      .first();

    return row ?? null;
  }

  private async assertAccount(
    db: Knex,
    accountId: string,
    branchId: string,
    side: 'from' | 'to',
  ): Promise<void> {
    const account = await db('acc_accounts')
      .withSchema(APP)
      .select<AccountCheckRow[]>(
        'id',
        'book_branch_id',
        'is_active',
        'is_postable',
      )
      .where({ id: accountId })
      .first();

    if (!account) {
      throw new UnprocessableEntityException({
        code: 'ACCOUNT_NOT_FOUND',
        message: `The ${side} account does not exist.`,
        account_id: accountId,
      });
    }

    if (account.book_branch_id !== branchId) {
      throw new UnprocessableEntityException({
        code: 'ACCOUNT_BOOK_MISMATCH',
        message: `The ${side} account must belong to the chart of the ${side} branch.`,
        account_id: accountId,
      });
    }

    if (!account.is_active || !account.is_postable) {
      throw new UnprocessableEntityException({
        code: 'ACCOUNT_NOT_POSTABLE',
        message: `The ${side} account is inactive or not a posting account.`,
        account_id: accountId,
      });
    }
  }

  private txQuery(knex: Knex): Knex.QueryBuilder {
    return knex('org_intercompany_transactions as t')
      .withSchema(APP)
      .join('branches as fb', 'fb.id', 't.from_branch_id')
      .join('branches as tb', 'tb.id', 't.to_branch_id');
  }

  private recQuery(knex: Knex): Knex.QueryBuilder {
    return knex('org_intercompany_reconciliations as r')
      .withSchema(APP)
      .join('branches as a', 'a.id', 'r.branch_a_id')
      .join('branches as b', 'b.id', 'r.branch_b_id');
  }

  private applyPairScope(builder: Knex.QueryBuilder, scope: DataScope): void {
    if (!scope.all_branches) {
      builder.where((inner) => {
        void inner
          .whereIn('t.from_branch_id', scope.branch_ids)
          .orWhereIn('t.to_branch_id', scope.branch_ids);
      });
    } else if (scope.excluded_branch_ids.length > 0) {
      builder
        .whereNotIn('t.from_branch_id', scope.excluded_branch_ids)
        .whereNotIn('t.to_branch_id', scope.excluded_branch_ids);
    }
  }
}
