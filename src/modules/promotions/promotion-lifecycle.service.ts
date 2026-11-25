import { ForbiddenException, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { DatabaseService } from '../../database/database.service';

import type {
  ApprovePromotionDto,
  PublishPromotionDto,
  RejectPromotionDto,
} from './dto/promotion.dto';
import type { PromoDef } from './engine/engine.types';
import { limitScopes } from './engine/engine';
import { PromotionCompilerService } from './promotion-compiler.service';
import { PromotionMarginService } from './promotion-margin.service';
import { PromotionSettingsService } from './promotion-settings.service';
import type { PromoSettingsRow } from './promotion-settings.service';
import { PromotionsAdminService } from './promotions-admin.service';
import {
  APP,
  assertTransition,
  conflict,
  forbidden,
  iso,
  notFound,
  unprocessable,
} from './promotions.common';
import type { Db, PromotionRow } from './promotions.common';

const RULE_BASED_EXCLUDED = ['tiered_discount', 'bundle', 'combo'];

/* a permission granted at restaurant level (the only level head-office rights exist at) */
export function hasTenantPermission(
  user: AuthenticatedUserContext,
  code: string,
): boolean {
  const grants = user.authorization.assignments
    .filter((a) => a.scope_type === 'tenant')
    .flatMap((a) => a.permissions.filter((p) => p.code === code));

  return (
    grants.some((g) => g.effect === 'allow') &&
    !grants.some((g) => g.effect === 'deny')
  );
}

/*
 * FR-PRM-024 — draft -> pending_approval -> approved -> scheduled/active ->
 * paused / expired / archived, with a frozen version (SHA-256) at approval,
 * separation of duties (BR-PRM-14), a second financial approval for deep or
 * costly promotions (BR-PRM-16) and rollback by cloning an earlier version.
 */
@Injectable()
export class PromotionLifecycleService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly compiler: PromotionCompilerService,
    private readonly admin: PromotionsAdminService,
    private readonly margin: PromotionMarginService,
    private readonly settings: PromotionSettingsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ----------------------------- checks ----------------------------- */

  private validateComplete(def: PromoDef): void {
    const ruleBased = !RULE_BASED_EXCLUDED.includes(def.promo_type);

    if (ruleBased && !def.rules.some((r) => r.benefits.length > 0)) {
      throw unprocessable(
        'PRM_NO_RULES',
        'The promotion needs at least one rule with a benefit.',
      );
    }

    if (def.rules.some((r) => r.benefits.length === 0) && ruleBased) {
      throw unprocessable(
        'PRM_NO_RULES',
        'Every rule needs at least one benefit.',
      );
    }

    if (def.promo_type === 'tiered_discount' && def.tiers.length === 0) {
      throw unprocessable(
        'PRM_INCOMPLETE_DEFINITION',
        'A tiered promotion needs its tiers.',
      );
    }

    if (
      (def.promo_type === 'bundle' || def.promo_type === 'combo') &&
      (def.slots.length === 0 ||
        !def.params.bundle_price ||
        new Decimal(def.params.bundle_price).lte(0))
    ) {
      throw unprocessable(
        'PRM_INCOMPLETE_DEFINITION',
        'A bundle or combo needs its slots and a price (params.bundle_price).',
      );
    }

    const hasChannel = def.all_channels || def.channels.length > 0;
    const hasBranch = def.all_branches || def.branch_ids.length > 0;

    if (!hasChannel || !hasBranch) {
      throw unprocessable(
        'PRM_SCOPE_REQUIRED',
        'Choose the channels and the branches the promotion runs on.',
      );
    }

    if (def.limits.length === 0 && def.params.no_limits_confirmed !== true) {
      throw unprocessable(
        'PRM_LIMITS_REQUIRED',
        'Set a limit or confirm that the promotion has none.',
      );
    }
  }

  private maxPercent(def: PromoDef): Decimal {
    let max = new Decimal(0);
    const take = (v: string | undefined): void => {
      if (v !== undefined && new Decimal(v).gt(max)) max = new Decimal(v);
    };

    for (const rule of def.rules) {
      for (const b of rule.benefits) {
        if (
          b.benefit_type === 'percentage_discount' ||
          b.benefit_type === 'second_item_discount' ||
          b.benefit_type === 'cross_item'
        ) {
          take(b.value_numeric);
        }

        if (b.benefit_type === 'bogo')
          take(b.params?.get_discount_percent ?? '100');
      }
    }

    for (const tier of def.tiers) {
      if (tier.benefit_type === 'percentage_discount') take(tier.value_numeric);
    }

    return max;
  }

  private budgetOf(def: PromoDef): Decimal | null {
    const found = def.limits.find(
      (l) =>
        l.limit_type === 'budget_amount' ||
        l.limit_type === 'max_total_discount_amount',
    );

    return found ? new Decimal(found.limit_value) : null;
  }

  requiredApprovers(
    def: PromoDef,
    settings: PromoSettingsRow,
  ): ('operations' | 'finance')[] {
    const budget = this.budgetOf(def);
    const finance =
      this.maxPercent(def).gt(settings.finance_approval_discount_percent) ||
      (budget !== null && budget.gt(settings.finance_approval_threshold));

    return finance ? ['operations', 'finance'] : ['operations'];
  }

  private async hasCompletedSimulation(
    db: Db,
    promotionId: string,
  ): Promise<boolean> {
    const found = await db('prm_simulations')
      .withSchema(APP)
      .where({ promotion_id: promotionId, status: 'completed' })
      .select<{ id: string }[]>('id')
      .first();

    return found !== undefined;
  }

  private async lockRow(
    trx: Knex.Transaction,
    id: string,
  ): Promise<PromotionRow> {
    const row = await trx('prm_promotions')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<PromotionRow[]>('*')
      .first();

    if (!row)
      throw notFound('PRM_PROMOTION_NOT_FOUND', 'Promotion was not found.');

    return row;
  }

  private async setStatus(
    trx: Knex.Transaction,
    row: PromotionRow,
    to: string,
    extra: Record<string, unknown>,
    userId: string,
  ): Promise<void> {
    assertTransition(row.status, to);
    await trx('prm_promotions')
      .withSchema(APP)
      .where({ id: row.id })
      .update({
        ...extra,
        status: to,
        updated_by: userId,
        updated_at: trx.fn.now(),
      });
  }

  /* the frozen, hashed copy that audits and rollbacks go back to (BR-PRM-15) */
  private async createVersionRecord(
    trx: Knex.Transaction,
    row: PromotionRow,
    approvedBy: string,
    rolledBackFrom: string | null,
  ): Promise<void> {
    const exists = await trx('prm_promotion_versions')
      .withSchema(APP)
      .where({ promotion_id: row.id, version_no: row.version_no })
      .select<{ id: string }[]>('id')
      .first();

    if (exists) return;

    const def = await this.compiler.compile(trx, row.id);

    if (!def) return;

    await trx('prm_promotion_versions')
      .withSchema(APP)
      .insert({
        promotion_id: row.id,
        version_no: row.version_no,
        definition_snapshot: JSON.stringify(def),
        checksum_sha256: this.compiler.checksum(def),
        approved_by: approvedBy,
        approved_at: trx.fn.now(),
        rolled_back_from_version_id: rolledBackFrom,
      });
  }

  /* ------------------------------ submit ---------------------------- */

  async submit(
    id: string,
    note: string | undefined,
    user: AuthenticatedUserContext,
  ) {
    const userId = user.claims.sub;
    const settings = await this.settings.get();

    return this.db().transaction(async (trx) => {
      const row = await this.lockRow(trx, id);

      if (row.status !== 'draft' && row.status !== 'rejected') {
        throw conflict(
          'PRM_INVALID_STATE_TRANSITION',
          `A promotion in status ${row.status} cannot be submitted.`,
        );
      }

      const def = await this.compiler.refreshSnapshot(trx, id);

      if (!def)
        throw notFound('PRM_PROMOTION_NOT_FOUND', 'Promotion was not found.');

      this.validateComplete(def);

      const budget = this.budgetOf(def);

      if (
        budget !== null &&
        budget.gt(settings.simulation_required_budget) &&
        !(await this.hasCompletedSimulation(trx, id))
      ) {
        throw unprocessable(
          'PRM_SIMULATION_REQUIRED',
          `A promotion with a budget above ${settings.simulation_required_budget} needs a completed simulation first.`,
        );
      }

      const required = this.requiredApprovers(def, settings);

      if (!settings.require_approval) {
        await this.setStatus(
          trx,
          row,
          'approved',
          { reject_reason: null },
          userId,
        );
        await this.createVersionRecord(trx, row, userId, null);
        await this.admin.audit(
          trx,
          id,
          'promotion',
          'auto_approved',
          null,
          { note },
          userId,
        );

        return { id, status: 'approved', required_approvers: [] as string[] };
      }

      await this.setStatus(
        trx,
        row,
        'pending_approval',
        { reject_reason: null },
        userId,
      );
      await this.admin.audit(
        trx,
        id,
        'promotion',
        'submitted',
        null,
        { note, required },
        userId,
      );

      return { id, status: 'pending_approval', required_approvers: required };
    });
  }

  /* ------------------------- approve / reject ----------------------- */

  async approve(
    id: string,
    kind: 'operations' | 'finance',
    dto: ApprovePromotionDto,
    user: AuthenticatedUserContext,
  ) {
    const userId = user.claims.sub;
    const settings = await this.settings.get();

    return this.db().transaction(async (trx) => {
      const row = await this.lockRow(trx, id);

      if (row.status !== 'pending_approval') {
        throw conflict(
          'PRM_INVALID_STATE_TRANSITION',
          `A promotion in status ${row.status} is not waiting for approval.`,
        );
      }

      if (row.created_by === userId) {
        throw forbidden(
          'PRM_SELF_APPROVAL_FORBIDDEN',
          'The person who created a promotion cannot approve it.',
        );
      }

      const def = await this.compiler.compile(trx, id);

      if (!def)
        throw notFound('PRM_PROMOTION_NOT_FOUND', 'Promotion was not found.');

      const required = this.requiredApprovers(def, settings);

      if (!required.includes(kind)) {
        throw conflict(
          'PRM_APPROVAL_NOT_REQUIRED',
          `A ${kind} approval is not required for this promotion.`,
        );
      }

      const done = await trx('prm_promotion_approvals')
        .withSchema(APP)
        .where({ promotion_id: id, decision: 'approved' })
        .select<{ approval_kind: string; approver_user_id: string }[]>(
          'approval_kind',
          'approver_user_id',
        );

      if (done.some((d) => d.approval_kind === kind)) {
        throw conflict(
          'PRM_ALREADY_APPROVED',
          `The ${kind} approval was already given.`,
        );
      }

      if (done.some((d) => d.approver_user_id === userId)) {
        throw forbidden(
          'PRM_SAME_APPROVER',
          'The two approvals must come from two different people.',
        );
      }

      let justification: string | null = null;

      if (kind === 'finance' && !(await this.hasCompletedSimulation(trx, id))) {
        justification = dto.finance_justification_note?.trim() ?? '';

        if (justification.length < 20) {
          throw unprocessable(
            'PRM_FINANCE_JUSTIFICATION_REQUIRED',
            'Without a simulation, the finance approval needs a written reason of at least 20 characters.',
          );
        }
      }

      await trx('prm_promotion_approvals')
        .withSchema(APP)
        .insert({
          promotion_id: id,
          approval_kind: kind,
          approver_user_id: userId,
          decision: 'approved',
          comment: dto.comment ?? null,
          finance_justification_note: justification,
        });

      const given = new Set([...done.map((d) => d.approval_kind), kind]);
      const pending = required.filter((r) => !given.has(r));

      if (pending.length === 0) {
        await this.setStatus(trx, row, 'approved', {}, userId);
        await this.createVersionRecord(trx, row, userId, null);
      }

      await this.admin.audit(
        trx,
        id,
        'promotion',
        `approved_${kind}`,
        null,
        dto,
        userId,
      );

      return {
        id,
        status: pending.length === 0 ? 'approved' : 'pending_approval',
        version_no: row.version_no,
        pending_approvers: pending,
      };
    });
  }

  async reject(
    id: string,
    dto: RejectPromotionDto,
    user: AuthenticatedUserContext,
  ) {
    const userId = user.claims.sub;

    return this.db().transaction(async (trx) => {
      const row = await this.lockRow(trx, id);

      if (row.status !== 'pending_approval') {
        throw conflict(
          'PRM_INVALID_STATE_TRANSITION',
          `A promotion in status ${row.status} is not waiting for approval.`,
        );
      }

      await trx('prm_promotion_approvals').withSchema(APP).insert({
        promotion_id: id,
        approval_kind: 'operations',
        approver_user_id: userId,
        decision: 'rejected',
        comment: dto.reason,
      });
      /* a new round starts from scratch: earlier approvals no longer count */
      await this.setStatus(
        trx,
        row,
        'rejected',
        { reject_reason: dto.reason },
        userId,
      );
      await this.admin.audit(
        trx,
        id,
        'promotion',
        'rejected',
        null,
        dto,
        userId,
      );

      return { id, status: 'rejected' };
    });
  }

  /* ------------------------------ publish --------------------------- */

  /* a live version of the same code is replaced when the new one starts */
  private async retireOthers(
    trx: Knex.Transaction,
    row: PromotionRow,
  ): Promise<void> {
    await trx('prm_promotions')
      .withSchema(APP)
      .where({ code: row.code })
      .whereNot({ id: row.id })
      .whereIn('status', ['active', 'paused'])
      .update({ status: 'archived', updated_at: trx.fn.now() });
  }

  private async activate(
    trx: Knex.Transaction,
    row: PromotionRow,
    validFrom: Date | null,
    validTo: Date | null,
    userId: string,
  ): Promise<'scheduled' | 'active'> {
    const now = new Date();
    const target = validFrom && validFrom > now ? 'scheduled' : 'active';

    await this.setStatus(
      trx,
      row,
      target,
      {
        valid_from: validFrom,
        valid_to: validTo,
        published_at: trx.fn.now(),
        published_by: userId,
        pause_reason: null,
        paused_at: null,
      },
      userId,
    );

    if (target === 'active') await this.retireOthers(trx, row);

    await this.compiler.refreshSnapshot(trx, row.id);
    await this.compiler.bumpRuleset(trx);

    return target;
  }

  async publish(
    id: string,
    dto: PublishPromotionDto,
    user: AuthenticatedUserContext,
  ) {
    const userId = user.claims.sub;
    const settings = await this.settings.get();
    const check = await this.margin.simulate(id, undefined);
    const blocking = check.breaches.filter((b) => b.breach_action === 'block');
    const approvals = check.breaches.filter(
      (b) => b.breach_action === 'require_approval',
    );

    if (blocking.length > 0) {
      throw unprocessable(
        'PRM_MARGIN_BREACH',
        `${blocking.length} item(s) would be sold under the minimum margin (e.g. ${blocking[0].name}).`,
      );
    }

    if (check.breaches.length > 0 && dto.confirm_margin_warning !== true) {
      throw unprocessable(
        'PRM_MARGIN_CONFIRM_REQUIRED',
        `${check.breaches.length} item(s) go under the minimum margin; send confirm_margin_warning to publish anyway.`,
      );
    }

    if (
      approvals.length > 0 &&
      !hasTenantPermission(user, 'promotion.override_margin')
    ) {
      throw new ForbiddenException({
        code: 'PRM_MARGIN_OVERRIDE_REQUIRED',
        message:
          'Publishing under the minimum margin needs the promotion.override_margin permission.',
      });
    }

    return this.db().transaction(async (trx) => {
      const row = await this.lockRow(trx, id);
      const direct =
        !settings.require_approval &&
        (row.status === 'draft' || row.status === 'rejected');

      if (row.status !== 'approved' && !direct) {
        throw conflict(
          'PRM_INVALID_STATE_TRANSITION',
          `A promotion in status ${row.status} cannot be published.`,
        );
      }

      const from = dto.starts_at ? new Date(dto.starts_at) : row.valid_from;
      const to = dto.ends_at ? new Date(dto.ends_at) : row.valid_to;

      if (to && to <= new Date()) {
        throw unprocessable(
          'PRM_WINDOW_ALREADY_PASSED',
          'The promotion period has already ended.',
        );
      }

      if (from && to && to <= from) {
        throw unprocessable(
          'PRM_INVALID_PERIOD',
          'The end must be after the start.',
        );
      }

      if (direct) {
        const def = await this.compiler.refreshSnapshot(trx, id);

        if (!def)
          throw notFound('PRM_PROMOTION_NOT_FOUND', 'Promotion was not found.');

        this.validateComplete(def);
        await this.setStatus(trx, row, 'approved', {}, userId);
        await this.createVersionRecord(
          trx,
          { ...row, status: 'approved' },
          userId,
          null,
        );
      }

      const fresh = await this.lockRow(trx, id);
      const status = await this.activate(trx, fresh, from, to, userId);

      for (const breach of check.breaches) {
        await trx('prm_margin_breaches').withSchema(APP).insert({
          promotion_id: id,
          menu_item_id: breach.item_id,
          expected_margin: breach.margin_percent,
          min_margin_percent: breach.min_margin_percent,
          breach_action: breach.breach_action,
          approved_by: userId,
          approved_at: new Date(),
        });
      }

      await this.admin.audit(
        trx,
        id,
        'promotion',
        'published',
        null,
        { status, from, to },
        userId,
      );

      const version = await trx('prm_promotion_versions')
        .withSchema(APP)
        .where({ promotion_id: id })
        .select<{ id: string }[]>('id')
        .first();

      return { id, status, current_version_id: version?.id ?? null };
    });
  }

  /* --------------------------- pause / resume ----------------------- */

  async pause(id: string, reason: string, user: AuthenticatedUserContext) {
    const userId = user.claims.sub;

    return this.db().transaction(async (trx) => {
      const row = await this.lockRow(trx, id);

      await this.setStatus(
        trx,
        row,
        'paused',
        { pause_reason: 'manual', paused_at: trx.fn.now() },
        userId,
      );
      await this.compiler.bumpRuleset(trx);
      await this.admin.audit(
        trx,
        id,
        'promotion',
        'paused',
        null,
        { reason },
        userId,
      );

      return { id, status: 'paused' };
    });
  }

  /* true when a limit or budget of the promotion is used up */
  async isExhausted(db: Db, def: PromoDef): Promise<boolean> {
    const total = limitScopes(def.limits, null, '', '').find(
      (s) => s.key === 'total',
    );

    if (!total) return false;

    const counter = await db('prm_usage_counters')
      .withSchema(APP)
      .where({ promotion_code: def.code, scope_key: 'total' })
      .select<{ used_count: number; used_amount: string }[]>(
        'used_count',
        'used_amount',
      )
      .first();

    return (
      (total.limit.count !== null &&
        (counter?.used_count ?? 0) >= total.limit.count) ||
      (total.limit.amount !== null &&
        new Decimal(counter?.used_amount ?? 0).gte(total.limit.amount))
    );
  }

  async resume(id: string, user: AuthenticatedUserContext) {
    const userId = user.claims.sub;

    return this.db().transaction(async (trx) => {
      const row = await this.lockRow(trx, id);
      const def = await this.compiler.compile(trx, id);

      if (!def)
        throw notFound('PRM_PROMOTION_NOT_FOUND', 'Promotion was not found.');

      if (row.status === 'paused' && (await this.isExhausted(trx, def))) {
        throw unprocessable(
          'PRM_BUDGET_EXHAUSTED',
          'The budget or the usage limit is used up. Start a new version with a higher limit.',
        );
      }

      const now = new Date();

      if (row.valid_to && row.valid_to <= now) {
        throw unprocessable(
          'PRM_WINDOW_ALREADY_PASSED',
          'The promotion period has already ended.',
        );
      }

      const target =
        row.valid_from && row.valid_from > now ? 'scheduled' : 'active';

      await this.setStatus(
        trx,
        row,
        target,
        { pause_reason: null, paused_at: null },
        userId,
      );
      await this.compiler.refreshSnapshot(trx, id);
      await this.compiler.bumpRuleset(trx);
      await this.admin.audit(
        trx,
        id,
        'promotion',
        'resumed',
        null,
        null,
        userId,
      );

      return { id, status: target };
    });
  }

  async archive(id: string, user: AuthenticatedUserContext) {
    const userId = user.claims.sub;

    return this.db().transaction(async (trx) => {
      const row = await this.lockRow(trx, id);

      await this.setStatus(trx, row, 'archived', {}, userId);
      await this.compiler.bumpRuleset(trx);
      await this.admin.audit(
        trx,
        id,
        'promotion',
        'archived',
        null,
        null,
        userId,
      );

      return { id, status: 'archived' };
    });
  }

  /* ------------------------ versions / rollback --------------------- */

  async versions(id: string) {
    const row = await this.admin.requireRow(this.db(), id);
    const items = await this.db()('prm_promotions as p')
      .withSchema(APP)
      .leftJoin('prm_promotion_versions as v', 'v.promotion_id', 'p.id')
      .where('p.code', row.code)
      .orderBy('p.version_no', 'desc')
      .select<
        {
          promotion_id: string;
          version_no: number;
          status: string;
          created_at: Date;
          published_at: Date | null;
          version_id: string | null;
          checksum_sha256: string | null;
          approved_by: string | null;
          approved_at: Date | null;
          rolled_back_from_version_id: string | null;
        }[]
      >(
        'p.id as promotion_id',
        'p.version_no',
        'p.status',
        'p.created_at',
        'p.published_at',
        'v.id as version_id',
        'v.checksum_sha256',
        'v.approved_by',
        'v.approved_at',
        'v.rolled_back_from_version_id',
      );

    return { code: row.code, data: items, total: items.length };
  }

  async rollback(
    id: string,
    versionId: string,
    reason: string,
    user: AuthenticatedUserContext,
  ) {
    const userId = user.claims.sub;

    return this.db().transaction(async (trx) => {
      const current = await this.admin.requireRow(trx, id);
      const target = await trx('prm_promotion_versions as v')
        .withSchema(APP)
        .join('prm_promotions as p', 'p.id', 'v.promotion_id')
        .where({ 'v.id': versionId, 'p.code': current.code })
        .select<{ promotion_id: string; version_no: number }[]>(
          'v.promotion_id',
          'v.version_no',
        )
        .first();

      if (!target)
        throw notFound(
          'PRM_VERSION_NOT_FOUND',
          'Version was not found for this promotion.',
        );

      const open = await trx('prm_promotions')
        .withSchema(APP)
        .where({ code: current.code })
        .whereIn('status', [
          'draft',
          'pending_approval',
          'approved',
          'rejected',
        ])
        .select<{ id: string }[]>('id')
        .first();

      if (open) {
        throw conflict(
          'PRM_VERSION_IN_PROGRESS',
          'There is already a version of this promotion being prepared.',
        );
      }

      const created = await this.admin.cloneAsDraft(
        trx,
        target.promotion_id,
        userId,
      );
      const row = await this.lockRow(trx, created.id);
      const def = await this.compiler.compile(trx, created.id);

      if (!def)
        throw notFound('PRM_PROMOTION_NOT_FOUND', 'Promotion was not found.');

      this.validateComplete(def);

      if (row.valid_to && row.valid_to <= new Date()) {
        throw unprocessable(
          'PRM_WINDOW_ALREADY_PASSED',
          'The period of that version has ended. Create a new version and set the period.',
        );
      }

      await this.setStatus(trx, row, 'approved', {}, userId);
      await this.createVersionRecord(
        trx,
        { ...row, status: 'approved' },
        userId,
        versionId,
      );

      const fresh = await this.lockRow(trx, created.id);

      await this.activate(trx, fresh, fresh.valid_from, fresh.valid_to, userId);
      await this.admin.audit(
        trx,
        created.id,
        'promotion',
        'rolled_back',
        { to_version: target.version_no },
        { reason },
        userId,
      );

      return {
        id: created.id,
        version_no: created.version_no,
        rolled_back_to: target.version_no,
      };
    });
  }

  /* ------------------------------- job ------------------------------ */

  /* start scheduled promotions and stop the ones whose period ended */
  async runDue(): Promise<{ activated: number; expired: number }> {
    return this.db().transaction(async (trx) => {
      const now = new Date();
      const due = await trx('prm_promotions')
        .withSchema(APP)
        .where({ status: 'scheduled' })
        .where('valid_from', '<=', now)
        .forUpdate()
        .select<PromotionRow[]>('*');
      let activated = 0;

      for (const row of due) {
        await trx('prm_promotions')
          .withSchema(APP)
          .where({ code: row.code })
          .whereNot({ id: row.id })
          .whereIn('status', ['active', 'paused'])
          .update({ status: 'archived', updated_at: trx.fn.now() });
        await trx('prm_promotions')
          .withSchema(APP)
          .where({ id: row.id })
          .update({ status: 'active', updated_at: trx.fn.now() });
        await this.compiler.refreshSnapshot(trx, row.id);
        activated += 1;
      }

      const expired = await trx('prm_promotions')
        .withSchema(APP)
        .whereIn('status', ['active', 'paused', 'scheduled'])
        .whereNotNull('valid_to')
        .where('valid_to', '<', now)
        .update({ status: 'expired', updated_at: trx.fn.now() });

      if (activated > 0 || expired > 0) await this.compiler.bumpRuleset(trx);

      return { activated, expired };
    });
  }

  /* shown on the detail screen */
  async approvalSummary(id: string) {
    const row = await this.admin.requireRow(this.db(), id);
    const def = await this.admin.definition(id);
    const settings = await this.settings.get();

    return {
      status: row.status,
      required_approvers: this.requiredApprovers(def, settings),
      valid_from: iso(row.valid_from),
      valid_to: iso(row.valid_to),
    };
  }
}
