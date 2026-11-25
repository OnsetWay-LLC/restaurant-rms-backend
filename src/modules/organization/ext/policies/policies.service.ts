import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../../auth/authorization/data-scope';
import type { DataScope } from '../../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../../database/database.service';
import { OrgAuditService } from '../common/org-audit.service';
import type { OrgAuditRow } from '../common/org-audit.service';
import { OrgNotifyService } from '../common/org-notify.service';
import {
  APP,
  assertIsoDay,
  dec4,
  pgCode,
  requireBranch,
  requireText,
  restaurantToday,
} from '../common/org.util';
import type { Db } from '../common/org.util';
import type {
  CreateOverrideDto,
  CreatePolicyDto,
  DecideOverrideDto,
  ExtendOverrideDto,
  PolicyAuditQueryDto,
  PolicyType,
  RejectOverrideDto,
  UpdatePolicyDto,
} from '../dto/org-ext.dto';

export interface PolicyView {
  id: string;
  policy_key: string;
  policy_type: PolicyType;
  description: string | null;
  is_active: boolean;
  value: unknown;
  effective_from: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface PolicyVersionView {
  id: string;
  value: unknown;
  effective_from: string;
  change_reason: string | null;
  defined_by: string | null;
  created_at: Date;
}

export interface OverrideView {
  id: string;
  policy_id: string;
  policy_key: string;
  branch_id: string;
  branch_name: string;
  override_value: unknown;
  reason: string;
  effective_from: string;
  expires_at: string | null;
  include_descendants: boolean;
  status: string;
  requested_by: string;
  requested_at: Date;
  approved_by: string | null;
  approved_at: Date | null;
  decision_notes: string | null;
  ended_at: Date | null;
}

export interface ResolvedPolicy {
  policy_key: string;
  policy_type: PolicyType;
  branch_id: string;
  as_of: string;
  found: boolean;
  value: unknown;
  source: 'policy' | 'override' | 'none';
  override_id: string | null;
  override_branch_id: string | null;
}

export interface PolicyAuditPage {
  data: OrgAuditRow[];
  total: number;
  limit: number;
  offset: number;
}

interface PolicyRow {
  id: string;
  policy_key: string;
  policy_type: PolicyType;
  description: string | null;
  is_active: boolean;
  created_at: Date;
  updated_at: Date | null;
}

interface OverrideRow {
  id: string;
  policy_id: string;
  branch_id: string;
  override_value: unknown;
  include_descendants: boolean;
  status: string;
  requested_by: string;
}

interface VersionRow {
  value: unknown;
  effective_from: string;
}

interface BranchParentRow {
  id: string;
  parent_branch_id: string | null;
}

const OVERRIDE_COLUMNS = [
  'o.id',
  'o.policy_id',
  'p.policy_key',
  'o.branch_id',
  'b.name as branch_name',
  'o.override_value',
  'o.reason',
  'o.effective_from',
  'o.expires_at',
  'o.include_descendants',
  'o.status',
  'o.requested_by',
  'o.requested_at',
  'o.approved_by',
  'o.approved_at',
  'o.decision_notes',
  'o.ended_at',
];

/* the value fits the policy type (422 POLICY_VALUE_INVALID otherwise) */
export function normalizePolicyValue(
  type: PolicyType,
  value: unknown,
): unknown {
  const invalid = (message: string): UnprocessableEntityException =>
    new UnprocessableEntityException({
      code: 'POLICY_VALUE_INVALID',
      message,
      policy_type: type,
    });

  switch (type) {
    case 'number':
    case 'percent': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw invalid(`A ${type} policy needs a numeric value.`);
      }

      if (type === 'percent' && (value < 0 || value > 100)) {
        throw invalid('A percent policy must be between 0 and 100.');
      }

      return value;
    }

    case 'money': {
      if (typeof value !== 'number' && typeof value !== 'string') {
        throw invalid('A money policy needs a number or a numeric string.');
      }

      let amount: Decimal;

      try {
        amount = new Decimal(value);
      } catch {
        throw invalid('A money policy needs a valid amount.');
      }

      if (!amount.isFinite() || amount.isNegative()) {
        throw invalid('A money policy cannot be negative.');
      }

      return dec4(amount);
    }

    case 'boolean':
      if (typeof value !== 'boolean') {
        throw invalid('A boolean policy needs true or false.');
      }

      return value;

    case 'string':
      if (typeof value !== 'string' || value.length > 1000) {
        throw invalid('A string policy needs text of at most 1000 characters.');
      }

      return value;

    default:
      if (value === null || value === undefined) {
        throw invalid('A json policy needs a value.');
      }

      return value;
  }
}

/*
 * FR-ORG-007 / 008 / 009 / BR-ORG-06 / BR-ORG-07 - policies defined once
 * (head office), read by every branch through resolve(), changed only by
 * a dated new version, and overridden for one branch (optionally its
 * descendants) only by an approved, reasoned, dated override.
 * resolve() is exported for POS / PUR / INV: org.policy.resolve(branch, key).
 */
@Injectable()
export class PoliciesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: OrgAuditService,
    private readonly notify: OrgNotifyService,
  ) {}

  /* ------------------------------ policies ---------------------------- */

  async create(dto: CreatePolicyDto, actorUserId: string): Promise<PolicyView> {
    const knex = this.databaseService.getConnection();
    const today = await restaurantToday(knex);
    const effectiveFrom = dto.effective_from ?? today;

    assertIsoDay(effectiveFrom, 'effective_from');

    const value = normalizePolicyValue(dto.policy_type, dto.value);
    const id = await knex.transaction(async (trx) => {
      const existing = await trx('org_policies')
        .withSchema(APP)
        .select('id')
        .where({ policy_key: dto.policy_key })
        .first<{ id: string }>();

      if (existing) throw this.keyExists();

      let policyId: string;

      try {
        const [row] = await trx('org_policies')
          .withSchema(APP)
          .insert({
            policy_key: dto.policy_key,
            policy_type: dto.policy_type,
            description: dto.description?.trim() || null,
            created_by: actorUserId,
          })
          .returning<{ id: string }[]>('id');

        policyId = row.id;
      } catch (error) {
        if (pgCode(error) === '23505') throw this.keyExists();

        throw error;
      }

      await this.insertVersion(
        trx,
        policyId,
        value,
        effectiveFrom,
        'Defined',
        actorUserId,
      );

      await this.audit.record(trx, {
        entity: 'policy',
        entityId: policyId,
        eventType: 'policy_defined',
        policyKey: dto.policy_key,
        after: { value, effective_from: effectiveFrom },
        actorUserId,
      });

      return policyId;
    });

    return this.getById(id);
  }

  async update(
    id: string,
    dto: UpdatePolicyDto,
    actorUserId: string,
  ): Promise<PolicyView> {
    const knex = this.databaseService.getConnection();
    const policy = await this.requirePolicy(knex, id);
    const today = await restaurantToday(knex);
    const effectiveFrom = dto.effective_from ?? today;

    assertIsoDay(effectiveFrom, 'effective_from');

    const value = normalizePolicyValue(policy.policy_type, dto.value);

    await knex.transaction(async (trx) => {
      const before = await this.versionAt(trx, id, today);

      await this.insertVersion(
        trx,
        id,
        value,
        effectiveFrom,
        dto.reason?.trim() || null,
        actorUserId,
      );

      if (dto.description !== undefined) {
        await trx('org_policies')
          .withSchema(APP)
          .where({ id })
          .update({
            description: dto.description.trim() || null,
            updated_at: trx.fn.now(),
          });
      } else {
        await trx('org_policies')
          .withSchema(APP)
          .where({ id })
          .update({ updated_at: trx.fn.now() });
      }

      await this.audit.record(trx, {
        entity: 'policy',
        entityId: id,
        eventType: 'policy_updated',
        policyKey: policy.policy_key,
        before: before ? { value: before.value } : null,
        after: { value, effective_from: effectiveFrom },
        reason: dto.reason?.trim() || null,
        actorUserId,
      });
    });

    return this.getById(id);
  }

  async list(): Promise<PolicyView[]> {
    const knex = this.databaseService.getConnection();
    const today = await restaurantToday(knex);
    const rows = await knex('org_policies')
      .withSchema(APP)
      .select<PolicyRow[]>(
        'id',
        'policy_key',
        'policy_type',
        'description',
        'is_active',
        'created_at',
        'updated_at',
      )
      .orderBy('policy_key', 'asc');
    const views: PolicyView[] = [];

    for (const row of rows) {
      views.push(await this.view(knex, row, today));
    }

    return views;
  }

  async getById(id: string): Promise<PolicyView> {
    const knex = this.databaseService.getConnection();
    const row = await this.requirePolicy(knex, id);

    return this.view(knex, row, await restaurantToday(knex));
  }

  async versions(id: string): Promise<PolicyVersionView[]> {
    const knex = this.databaseService.getConnection();

    await this.requirePolicy(knex, id);

    return knex('org_policy_versions')
      .withSchema(APP)
      .select<PolicyVersionView[]>(
        'id',
        'value',
        'effective_from',
        'change_reason',
        'defined_by',
        'created_at',
      )
      .where({ policy_id: id })
      .orderBy('effective_from', 'desc')
      .orderBy('created_at', 'desc');
  }

  /* --------------------------- resolve / history ---------------------- */

  /*
   * org.policy.resolve(branch_id, policy_key). With `atDate` it rebuilds
   * what the policy was on that day (BR-ORG-07); without it the value in
   * force now. An unknown key is 404, never a silent default.
   */
  async resolve(
    policyKey: string,
    branchId: string,
    atDate?: string,
    db?: Db,
  ): Promise<ResolvedPolicy> {
    const knex = db ?? this.databaseService.getConnection();
    const policy = await knex('org_policies')
      .withSchema(APP)
      .select<PolicyRow[]>(
        'id',
        'policy_key',
        'policy_type',
        'description',
        'is_active',
        'created_at',
        'updated_at',
      )
      .where({ policy_key: policyKey })
      .first();

    if (!policy) {
      throw new NotFoundException({
        code: 'POLICY_NOT_FOUND',
        message: `Policy ${policyKey} is not defined.`,
      });
    }

    const branch = await requireBranch(knex, branchId);
    const today = await restaurantToday(knex);
    const asOf = atDate ?? today;

    if (atDate) assertIsoDay(atDate, 'at');

    const override = await this.activeOverride(
      knex,
      policy.id,
      branch.id,
      asOf,
      atDate === undefined,
    );

    if (override) {
      return {
        policy_key: policy.policy_key,
        policy_type: policy.policy_type,
        branch_id: branch.id,
        as_of: asOf,
        found: true,
        value: override.override_value,
        source: 'override',
        override_id: override.id,
        override_branch_id: override.branch_id,
      };
    }

    const version = await this.versionAt(knex, policy.id, asOf);

    return {
      policy_key: policy.policy_key,
      policy_type: policy.policy_type,
      branch_id: branch.id,
      as_of: asOf,
      found: version !== undefined,
      value: version ? version.value : null,
      source: version ? 'policy' : 'none',
      override_id: null,
      override_branch_id: null,
    };
  }

  resolveScoped(
    policyKey: string,
    branchId: string,
    atDate: string | undefined,
    scope: DataScope,
  ): Promise<ResolvedPolicy> {
    assertBranchInScope(scope, branchId);

    return this.resolve(policyKey, branchId, atDate);
  }

  /* every event of one policy, oldest first (the timeline of FR-ORG-009) */
  async timeline(
    policyKey: string,
    branchId: string | undefined,
    scope: DataScope,
  ): Promise<OrgAuditRow[]> {
    const knex = this.databaseService.getConnection();

    if (branchId) assertBranchInScope(scope, branchId);

    const builder = knex('org_audit_events')
      .withSchema(APP)
      .select<OrgAuditRow[]>('*')
      .where({ policy_key: policyKey })
      .orderBy('created_at', 'asc');

    if (branchId) {
      builder.where((inner) => {
        void inner.whereNull('branch_id').orWhere('branch_id', branchId);
      });
    }

    const rows = await builder;

    return rows;
  }

  async auditLog(
    query: PolicyAuditQueryDto,
    scope: DataScope,
  ): Promise<PolicyAuditPage> {
    const knex = this.databaseService.getConnection();
    const limit = query.limit ?? 100;
    const offset = query.offset ?? 0;

    if (query.from) assertIsoDay(query.from, 'from');

    if (query.to) assertIsoDay(query.to, 'to');

    const build = (): Knex.QueryBuilder => {
      const builder = knex('org_audit_events')
        .withSchema(APP)
        .whereIn('entity', ['policy', 'policy_override']);

      if (query.key) builder.where('policy_key', query.key);

      if (query.branch_id) {
        assertBranchInScope(scope, query.branch_id);
        builder.where('branch_id', query.branch_id);
      } else {
        applyBranchScope(builder, 'branch_id', scope);
      }

      if (query.from)
        builder.where('created_at', '>=', `${query.from}T00:00:00Z`);

      if (query.to) {
        builder.where('created_at', '<', knex.raw(`(?::date + 1)`, [query.to]));
      }

      return builder;
    };
    const totalRows = await build().count<{ count: string }[]>('id as count');
    const data = await build()
      .select<OrgAuditRow[]>('*')
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset(offset);

    return {
      data,
      total: Number(totalRows[0]?.count ?? 0),
      limit,
      offset,
    };
  }

  /* ------------------------------ overrides --------------------------- */

  async requestOverride(
    policyId: string,
    dto: CreateOverrideDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<OverrideView> {
    assertBranchInScope(scope, dto.branch_id);

    const reason = requireText(
      dto.reason,
      'OVERRIDE_REASON_REQUIRED',
      'A reason is required for a policy override.',
    );

    assertIsoDay(dto.effective_from, 'effective_from');

    if (dto.expires_at) {
      assertIsoDay(dto.expires_at, 'expires_at');

      if (dto.expires_at < dto.effective_from) {
        throw new UnprocessableEntityException({
          code: 'OVERRIDE_DATES_INVALID',
          message: 'expires_at cannot be before effective_from.',
        });
      }
    }

    const knex = this.databaseService.getConnection();
    const policy = await this.requirePolicy(knex, policyId);
    const branch = await requireBranch(knex, dto.branch_id);
    const value = normalizePolicyValue(policy.policy_type, dto.override_value);
    const today = await restaurantToday(knex);
    const id = await knex.transaction(async (trx) => {
      /* an approved override whose end date passed no longer blocks */
      await trx('org_policy_overrides')
        .withSchema(APP)
        .where({
          policy_id: policyId,
          branch_id: branch.id,
          status: 'approved',
        })
        .where('expires_at', '<', today)
        .update({ status: 'expired' });

      let overrideId: string;

      try {
        const [row] = await trx('org_policy_overrides')
          .withSchema(APP)
          .insert({
            policy_id: policyId,
            branch_id: branch.id,
            override_value: JSON.stringify(value),
            reason,
            effective_from: dto.effective_from,
            expires_at: dto.expires_at ?? null,
            include_descendants: dto.include_descendants ?? false,
            requested_by: actorUserId,
          })
          .returning<{ id: string }[]>('id');

        overrideId = row.id;
      } catch (error) {
        if (pgCode(error) === '23505') {
          throw new ConflictException({
            code: 'POLICY_OVERRIDE_CONFLICT',
            message:
              'This branch already has an open override of this policy. End or extend it first.',
          });
        }

        throw error;
      }

      await this.audit.record(trx, {
        entity: 'policy_override',
        entityId: overrideId,
        eventType: 'policy_override_requested',
        branchId: branch.id,
        policyKey: policy.policy_key,
        after: {
          value,
          effective_from: dto.effective_from,
          expires_at: dto.expires_at ?? null,
        },
        reason,
        actorUserId,
      });

      return overrideId;
    });

    await this.notify.send({
      type: 'org.policy_override.pending',
      params: { policy: policy.policy_key, branch: branch.name },
      entity: { kind: 'org_policy_override', id, label: policy.policy_key },
      actorUserId,
      permissionCodes: ['org.policy.override.approve'],
      dedupeKey: `org-override-${id}`,
    });

    return this.getOverride(policyId, id);
  }

  async listOverrides(
    policyId: string,
    scope: DataScope,
  ): Promise<OverrideView[]> {
    const knex = this.databaseService.getConnection();

    await this.requirePolicy(knex, policyId);

    const builder = this.overrideQuery(knex).where('o.policy_id', policyId);

    applyBranchScope(builder, 'o.branch_id', scope);

    return builder
      .select<OverrideView[]>(OVERRIDE_COLUMNS)
      .orderBy('o.requested_at', 'desc');
  }

  async getOverride(
    policyId: string,
    overrideId: string,
  ): Promise<OverrideView> {
    const knex = this.databaseService.getConnection();
    const row = await this.overrideQuery(knex)
      .select<OverrideView[]>(OVERRIDE_COLUMNS)
      .where({ 'o.id': overrideId, 'o.policy_id': policyId })
      .first();

    if (!row) throw this.overrideNotFound();

    return row;
  }

  async approveOverride(
    policyId: string,
    overrideId: string,
    dto: DecideOverrideDto,
    actorUserId: string,
  ): Promise<OverrideView> {
    const existing = await this.getOverride(policyId, overrideId);

    await this.decide(existing, 'approved', dto.notes ?? null, actorUserId);

    return this.getOverride(policyId, overrideId);
  }

  async rejectOverride(
    policyId: string,
    overrideId: string,
    dto: RejectOverrideDto,
    actorUserId: string,
  ): Promise<OverrideView> {
    const reason = requireText(
      dto.reason,
      'REJECTION_REASON_REQUIRED',
      'A reason is required to reject the override.',
    );
    const existing = await this.getOverride(policyId, overrideId);

    await this.decide(existing, 'rejected', reason, actorUserId);

    return this.getOverride(policyId, overrideId);
  }

  async endOverride(
    policyId: string,
    overrideId: string,
    actorUserId: string,
  ): Promise<OverrideView> {
    const existing = await this.getOverride(policyId, overrideId);
    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      const changed = await trx('org_policy_overrides')
        .withSchema(APP)
        .where({ id: overrideId })
        .whereIn('status', ['approved', 'requested'])
        .update(
          existing.status === 'requested'
            ? {
                status: 'cancelled',
                ended_at: trx.fn.now(),
                ended_by: actorUserId,
              }
            : {
                status: 'ended',
                ended_at: trx.fn.now(),
                ended_by: actorUserId,
              },
        );

      if (changed === 0) throw this.notOpen();

      await this.audit.record(trx, {
        entity: 'policy_override',
        entityId: overrideId,
        eventType: 'policy_override_ended',
        branchId: existing.branch_id,
        policyKey: existing.policy_key,
        before: { status: existing.status },
        actorUserId,
      });
    });

    return this.getOverride(policyId, overrideId);
  }

  async extendOverride(
    policyId: string,
    overrideId: string,
    dto: ExtendOverrideDto,
    actorUserId: string,
  ): Promise<OverrideView> {
    assertIsoDay(dto.expires_at, 'expires_at');

    const existing = await this.getOverride(policyId, overrideId);

    if (existing.status !== 'approved' && existing.status !== 'expired') {
      throw this.notOpen();
    }

    if (dto.expires_at < existing.effective_from) {
      throw new UnprocessableEntityException({
        code: 'OVERRIDE_DATES_INVALID',
        message: 'expires_at cannot be before effective_from.',
      });
    }

    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      if (existing.status === 'expired') {
        /* a lapsed override can be revived only when nothing else is open */
        const open = await trx('org_policy_overrides')
          .withSchema(APP)
          .select('id')
          .where({
            policy_id: policyId,
            branch_id: existing.branch_id,
          })
          .whereIn('status', ['requested', 'approved'])
          .first<{ id: string }>();

        if (open) {
          throw new ConflictException({
            code: 'POLICY_OVERRIDE_CONFLICT',
            message: 'Another override of this policy is open for the branch.',
          });
        }
      }

      await trx('org_policy_overrides')
        .withSchema(APP)
        .where({ id: overrideId })
        .update({ status: 'approved', expires_at: dto.expires_at });

      await this.audit.record(trx, {
        entity: 'policy_override',
        entityId: overrideId,
        eventType: 'policy_override_extended',
        branchId: existing.branch_id,
        policyKey: existing.policy_key,
        before: { expires_at: existing.expires_at },
        after: { expires_at: dto.expires_at },
        actorUserId,
      });
    });

    return this.getOverride(policyId, overrideId);
  }

  /* daily job: approved overrides whose end date passed become expired */
  async expireDue(): Promise<number> {
    const knex = this.databaseService.getConnection();
    const today = await restaurantToday(knex);
    const rows = await knex('org_policy_overrides as o')
      .withSchema(APP)
      .join('org_policies as p', 'p.id', 'o.policy_id')
      .select<
        {
          id: string;
          branch_id: string;
          policy_key: string;
          requested_by: string;
        }[]
      >('o.id', 'o.branch_id', 'p.policy_key', 'o.requested_by')
      .where('o.status', 'approved')
      .where('o.expires_at', '<', today);

    for (const row of rows) {
      await knex.transaction(async (trx) => {
        const changed = await trx('org_policy_overrides')
          .withSchema(APP)
          .where({ id: row.id, status: 'approved' })
          .update({ status: 'expired' });

        if (changed === 0) return;

        await this.audit.record(trx, {
          entity: 'policy_override',
          entityId: row.id,
          eventType: 'policy_override_expired',
          branchId: row.branch_id,
          policyKey: row.policy_key,
          actorUserId: null,
        });
      });
    }

    return rows.length;
  }

  /* ------------------------------- helpers ---------------------------- */

  private async decide(
    existing: OverrideView,
    decision: 'approved' | 'rejected',
    notes: string | null,
    actorUserId: string,
  ): Promise<void> {
    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      const changed = await trx('org_policy_overrides')
        .withSchema(APP)
        .where({ id: existing.id, status: 'requested' })
        .update({
          status: decision,
          approved_by: actorUserId,
          approved_at: trx.fn.now(),
          decision_notes: notes,
        });

      if (changed === 0) {
        throw new ConflictException({
          code: 'POLICY_OVERRIDE_ALREADY_DECIDED',
          message: 'This override was already decided.',
        });
      }

      await this.audit.record(trx, {
        entity: 'policy_override',
        entityId: existing.id,
        eventType:
          decision === 'approved'
            ? 'policy_override_approved'
            : 'policy_override_rejected',
        branchId: existing.branch_id,
        policyKey: existing.policy_key,
        after: {
          value: existing.override_value,
          effective_from: existing.effective_from,
          expires_at: existing.expires_at,
        },
        reason: notes,
        actorUserId,
      });
    });

    await this.notify.send({
      type: 'org.policy_override.decided',
      params: { policy: existing.policy_key, decision },
      entity: {
        kind: 'org_policy_override',
        id: existing.id,
        label: existing.policy_key,
      },
      actorUserId,
      userIds: [existing.requested_by],
    });
  }

  private overrideQuery(knex: Knex): Knex.QueryBuilder {
    return knex('org_policy_overrides as o')
      .withSchema(APP)
      .join('org_policies as p', 'p.id', 'o.policy_id')
      .join('branches as b', 'b.id', 'o.branch_id');
  }

  /* the override in force for the branch itself or an ancestor that passes it down */
  private async activeOverride(
    db: Db,
    policyId: string,
    branchId: string,
    asOf: string,
    current: boolean,
  ): Promise<OverrideRow | undefined> {
    const parents = await db('branches')
      .withSchema(APP)
      .select<BranchParentRow[]>('id', 'parent_branch_id');
    const parentOf = new Map(
      parents.map((row) => [row.id, row.parent_branch_id]),
    );
    const chain: string[] = [];
    let cursor: string | null | undefined = branchId;

    while (cursor && !chain.includes(cursor) && chain.length < 20) {
      chain.push(cursor);
      cursor = parentOf.get(cursor);
    }

    const builder = db('org_policy_overrides')
      .withSchema(APP)
      .select<OverrideRow[]>(
        'id',
        'policy_id',
        'branch_id',
        'override_value',
        'include_descendants',
        'status',
        'requested_by',
      )
      .where({ policy_id: policyId })
      .whereIn('branch_id', chain)
      .where('effective_from', '<=', asOf)
      .where((inner) => {
        void inner.whereNull('expires_at').orWhere('expires_at', '>=', asOf);
      });

    if (current) {
      builder.where({ status: 'approved' }).whereNull('ended_at');
    } else {
      builder
        .whereIn('status', ['approved', 'ended', 'expired'])
        .whereNotNull('approved_at')
        .whereRaw('approved_at::date <= ?', [asOf])
        .where((inner) => {
          void inner
            .whereNull('ended_at')
            .orWhereRaw('ended_at::date > ?', [asOf]);
        });
    }

    const rows = await builder;
    const candidates = rows
      .filter((row) => row.branch_id === branchId || row.include_descendants)
      .sort((a, b) => chain.indexOf(a.branch_id) - chain.indexOf(b.branch_id));

    return candidates[0];
  }

  private versionAt(
    db: Db,
    policyId: string,
    day: string,
  ): Promise<VersionRow | undefined> {
    return db('org_policy_versions')
      .withSchema(APP)
      .select<VersionRow[]>('value', 'effective_from')
      .where({ policy_id: policyId })
      .where('effective_from', '<=', day)
      .orderBy('effective_from', 'desc')
      .orderBy('created_at', 'desc')
      .first();
  }

  private async insertVersion(
    trx: Knex.Transaction,
    policyId: string,
    value: unknown,
    effectiveFrom: string,
    reason: string | null,
    actorUserId: string,
  ): Promise<void> {
    await trx('org_policy_versions')
      .withSchema(APP)
      .insert({
        policy_id: policyId,
        value: JSON.stringify(value),
        effective_from: effectiveFrom,
        change_reason: reason,
        defined_by: actorUserId,
      });
  }

  private async view(
    db: Db,
    row: PolicyRow,
    today: string,
  ): Promise<PolicyView> {
    const version = await this.versionAt(db, row.id, today);

    return {
      ...row,
      value: version ? version.value : null,
      effective_from: version ? version.effective_from : null,
    };
  }

  private async requirePolicy(db: Db, id: string): Promise<PolicyRow> {
    const row = await db('org_policies')
      .withSchema(APP)
      .select<PolicyRow[]>(
        'id',
        'policy_key',
        'policy_type',
        'description',
        'is_active',
        'created_at',
        'updated_at',
      )
      .where({ id })
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'POLICY_NOT_FOUND',
        message: 'Policy was not found.',
      });
    }

    return row;
  }

  private keyExists(): ConflictException {
    return new ConflictException({
      code: 'POLICY_KEY_EXISTS',
      message: 'A policy with this key already exists.',
    });
  }

  private overrideNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'POLICY_OVERRIDE_NOT_FOUND',
      message: 'Override was not found.',
    });
  }

  private notOpen(): ConflictException {
    return new ConflictException({
      code: 'POLICY_OVERRIDE_NOT_OPEN',
      message: 'The override is not open (already ended, rejected or expired).',
    });
  }
}
