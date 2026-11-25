import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { AuthorizationContextService } from '../../auth/authorization/authorization-context.service';
import { DatabaseService } from '../../database/database.service';
import { AuditLogService } from '../system-tools/audit/audit-log.service';

import { normalizeActionPattern } from './sec-route';
import { SOD_CATALOG, SOD_RULE_LABELS, sodActionInfo } from './sod-catalog';
import type { SodCatalogDocument } from './sod-catalog';

const APP = 'app';
const CACHE_TTL_MS = 30000;

export type SodRuleType = 'permission_pair' | 'same_document';
export type SodMode = 'block' | 'warn';

export interface SodRuleRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  rule_type: SodRuleType;
  permission_a: string | null;
  permission_b: string | null;
  action_a: string | null;
  action_b: string | null;
  mode: SodMode;
  is_active: boolean;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
  /* same_document: false when a step is not in the catalog (the rule does nothing) */
  actions_known?: boolean;
  /* permission_pair: false when a permission code does not exist */
  permissions_known?: boolean;
  name_ar?: string | null;
  name_en?: string | null;
  description_ar?: string | null;
  description_en?: string | null;
}

export interface SodRuleInput {
  code: string;
  name: string;
  description?: string;
  rule_type: SodRuleType;
  permission_a?: string;
  permission_b?: string;
  action_a?: string;
  action_b?: string;
  mode?: SodMode;
  is_active?: boolean;
}

export interface SodViolationRow {
  id: string;
  rule_id: string | null;
  rule_code: string;
  rule_type: SodRuleType;
  outcome: 'blocked' | 'warned';
  actor_user_id: string | null;
  target_user_id: string | null;
  entity_key: string | null;
  action: string | null;
  details: unknown;
  occurred_at: Date;
}

export interface SodConflict {
  rule_code: string;
  user_id: string;
  username: string;
  full_name: string;
  permission_a: string;
  permission_b: string;
}

interface UserLookup {
  id: string;
  username: string;
  full_name: string;
}

@Injectable()
export class SodService {
  private cache: { at: number; rules: SodRuleRow[] } | null = null;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly authorizationContext: AuthorizationContextService,
    private readonly audit: AuditLogService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ rules ------------------------------ */

  async list(): Promise<SodRuleRow[]> {
    const rows = await this.db()('sec_sod_rules')
      .withSchema(APP)
      .select<SodRuleRow[]>('*')
      .orderBy('code');

    return this.decorate(rows);
  }

  /* the steps a same_document rule can use, grouped by document */
  actions(): SodCatalogDocument[] {
    return SOD_CATALOG;
  }

  /*
   * Adds the Arabic / English labels of the ready-made rules, and tells the
   * screen which rules cannot work (a step or a permission that does not exist).
   */
  private async decorate(rows: SodRuleRow[]): Promise<SodRuleRow[]> {
    const codes = [
      ...new Set(
        rows
          .flatMap((row) => [row.permission_a, row.permission_b])
          .filter((code): code is string => typeof code === 'string'),
      ),
    ];
    const known = new Set<string>(
      codes.length === 0
        ? []
        : (
            await this.db()('sec_permissions')
              .withSchema(APP)
              .whereIn('code', codes)
              .select<{ code: string }[]>('code')
          ).map((entry) => entry.code),
    );

    return rows.map((row) => {
      const labels = SOD_RULE_LABELS[row.code];

      return {
        ...row,
        name_ar: labels?.name_ar ?? null,
        name_en: labels?.name_en ?? row.name,
        description_ar: labels?.description_ar ?? null,
        description_en: labels?.description_en ?? row.description,
        actions_known:
          row.rule_type === 'same_document'
            ? sodActionInfo(row.action_a) !== undefined &&
              sodActionInfo(row.action_b) !== undefined
            : undefined,
        permissions_known:
          row.rule_type === 'permission_pair'
            ? known.has(row.permission_a ?? '') &&
              known.has(row.permission_b ?? '')
            : undefined,
      };
    });
  }

  /*
   * A new rule (or a patch that touches its steps / permissions) must name
   * things that exist: otherwise the rule would be saved and prevent nothing.
   */
  private async assertKnown(input: SodRuleInput): Promise<void> {
    if (input.rule_type === 'permission_pair') {
      const fields: [string, string | undefined][] = [
        ['permission_a', input.permission_a],
        ['permission_b', input.permission_b],
      ];

      for (const [field, code] of fields) {
        const row = await this.db()('sec_permissions')
          .withSchema(APP)
          .where({ code: code ?? '' })
          .select('code')
          .first<{ code: string } | undefined>();

        if (!row) {
          throw new UnprocessableEntityException({
            code: 'SOD_PERMISSION_UNKNOWN',
            message: `Permission '${code ?? ''}' does not exist.`,
            field,
            permission: code,
          });
        }
      }

      return;
    }

    const steps: [string, string | undefined][] = [
      ['action_a', input.action_a],
      ['action_b', input.action_b],
    ];
    const infos = steps.map(([field, action]) => {
      const info = sodActionInfo(action);

      if (!info) {
        throw new UnprocessableEntityException({
          code: 'SOD_ACTION_UNKNOWN',
          message: `'${action ?? ''}' is not a known step. See GET /security/sod-actions.`,
          field,
          action,
        });
      }

      return info;
    });

    if (infos[0].document.document !== infos[1].document.document) {
      throw new UnprocessableEntityException({
        code: 'SOD_ACTIONS_DIFFERENT_DOCUMENTS',
        message: 'Both steps of a rule must belong to the same document.',
        document_a: infos[0].document.document,
        document_b: infos[1].document.document,
      });
    }
  }

  async get(id: string): Promise<SodRuleRow> {
    const row = await this.db()('sec_sod_rules')
      .withSchema(APP)
      .where({ id })
      .select<SodRuleRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'SOD_RULE_NOT_FOUND',
        message: 'Segregation of duties rule was not found.',
      });
    }

    return row;
  }

  private shape(
    input: Partial<SodRuleInput>,
    type: SodRuleType,
  ): Record<string, unknown> {
    if (type === 'permission_pair') {
      return {
        permission_a: input.permission_a ?? null,
        permission_b: input.permission_b ?? null,
        action_a: null,
        action_b: null,
      };
    }

    return {
      permission_a: null,
      permission_b: null,
      action_a: input.action_a ? normalizeActionPattern(input.action_a) : null,
      action_b: input.action_b ? normalizeActionPattern(input.action_b) : null,
    };
  }

  async create(input: SodRuleInput, userId: string): Promise<SodRuleRow> {
    this.assertShape(input);
    await this.assertKnown(input);

    try {
      const [row] = await this.db()('sec_sod_rules')
        .withSchema(APP)
        .insert({
          code: input.code,
          name: input.name,
          description: input.description ?? null,
          rule_type: input.rule_type,
          ...this.shape(input, input.rule_type),
          mode: input.mode ?? 'block',
          is_active: input.is_active ?? true,
          created_by: userId,
        })
        .returning<SodRuleRow[]>('*');

      this.cache = null;

      return (await this.decorate([row]))[0];
    } catch (error) {
      if ((error as { code?: unknown }).code === '23505') {
        throw new ConflictException({
          code: 'SOD_RULE_CODE_EXISTS',
          message: 'A rule with this code already exists.',
        });
      }

      throw error;
    }
  }

  async update(id: string, patch: Partial<SodRuleInput>): Promise<SodRuleRow> {
    const current = await this.get(id);
    const merged: SodRuleInput = {
      code: current.code,
      name: patch.name ?? current.name,
      description: patch.description ?? current.description ?? undefined,
      rule_type: current.rule_type,
      permission_a: patch.permission_a ?? current.permission_a ?? undefined,
      permission_b: patch.permission_b ?? current.permission_b ?? undefined,
      action_a: patch.action_a ?? current.action_a ?? undefined,
      action_b: patch.action_b ?? current.action_b ?? undefined,
      mode: patch.mode ?? current.mode,
      is_active: patch.is_active ?? current.is_active,
    };

    this.assertShape(merged);

    const touchesSteps =
      patch.permission_a !== undefined ||
      patch.permission_b !== undefined ||
      patch.action_a !== undefined ||
      patch.action_b !== undefined;

    if (touchesSteps) {
      await this.assertKnown(merged);
    }

    await this.db()('sec_sod_rules')
      .withSchema(APP)
      .where({ id })
      .update({
        name: merged.name,
        description: merged.description ?? null,
        ...this.shape(merged, current.rule_type),
        mode: merged.mode,
        is_active: merged.is_active,
        updated_at: new Date(),
      });

    this.cache = null;

    return (await this.decorate([await this.get(id)]))[0];
  }

  async remove(id: string): Promise<{ deleted: true }> {
    const count = await this.db()('sec_sod_rules')
      .withSchema(APP)
      .where({ id })
      .delete();

    if (count === 0) {
      await this.get(id);
    }

    this.cache = null;

    return { deleted: true };
  }

  private assertShape(input: SodRuleInput): void {
    const pair = input.rule_type === 'permission_pair';
    const a = pair ? input.permission_a : input.action_a;
    const b = pair ? input.permission_b : input.action_b;

    if (
      !pair &&
      a &&
      b &&
      normalizeActionPattern(a) === normalizeActionPattern(b)
    ) {
      throw new UnprocessableEntityException({
        code: 'SOD_SAME_ACTION',
        message: 'The two steps of a rule must be different.',
      });
    }

    if (!a || !b || a === b) {
      throw new UnprocessableEntityException({
        code: 'SOD_RULE_INVALID',
        message: pair
          ? 'permission_pair needs two different permission codes (permission_a, permission_b).'
          : "same_document needs two different actions (action_a, action_b) like 'POST /accounting/journal-entries'.",
      });
    }
  }

  async activeRules(): Promise<SodRuleRow[]> {
    const now = Date.now();

    if (this.cache && now - this.cache.at < CACHE_TTL_MS) {
      return this.cache.rules;
    }

    const rows = await this.db()('sec_sod_rules')
      .withSchema(APP)
      .where({ is_active: true })
      .select<SodRuleRow[]>('*');
    const rules = rows.map((row) => ({
      ...row,
      action_a: row.action_a ? normalizeActionPattern(row.action_a) : null,
      action_b: row.action_b ? normalizeActionPattern(row.action_b) : null,
    }));

    this.cache = { at: now, rules };

    return rules;
  }

  /* ------------------------ same-document rules ---------------------- */

  /*
   * Before an action B: has the same user already done action A on this
   * document? Block (403 SOD_VIOLATION) or warn, and always record it.
   */
  async checkBefore(
    action: string,
    entityKey: string | null,
    actor: { id: string; name: string },
    ip: string | null,
  ): Promise<void> {
    if (entityKey === null) {
      return;
    }

    const rules = (await this.activeRules()).filter(
      (rule) => rule.rule_type === 'same_document' && rule.action_b === action,
    );

    for (const rule of rules) {
      const prior = await this.db()('sec_sod_actions')
        .withSchema(APP)
        .where({
          rule_id: rule.id,
          entity_key: entityKey,
          actor_user_id: actor.id,
        })
        .select<{ id: string }[]>('id')
        .first();

      if (!prior) {
        continue;
      }

      const outcome = rule.mode === 'block' ? 'blocked' : 'warned';

      await this.recordViolation(
        rule,
        outcome,
        actor,
        null,
        entityKey,
        action,
        {
          first_action: rule.action_a,
        },
      );
      await this.audit.record({
        module: 'SEC',
        action: 'security.sod.violation',
        entityType: 'sod_rule',
        entityId: rule.code,
        actorUserId: actor.id,
        actorName: actor.name,
        severity: outcome === 'blocked' ? 'critical' : 'warning',
        details: {
          outcome,
          entity_key: entityKey,
          action,
          first_action: rule.action_a,
        },
        ip,
      });

      if (rule.mode === 'block') {
        throw new ForbiddenException({
          code: 'SOD_VIOLATION',
          message: rule.name,
          rule_code: rule.code,
        });
      }
    }
  }

  /* After a successful action A: remember who did it on which document. */
  async markAfter(
    action: string,
    entityKey: string | null,
    actorId: string,
  ): Promise<void> {
    if (entityKey === null) {
      return;
    }

    const rules = (await this.activeRules()).filter(
      (rule) => rule.rule_type === 'same_document' && rule.action_a === action,
    );

    for (const rule of rules) {
      await this.db()('sec_sod_actions')
        .withSchema(APP)
        .insert({
          rule_id: rule.id,
          entity_key: entityKey,
          actor_user_id: actorId,
        })
        .onConflict(['rule_id', 'entity_key', 'actor_user_id'])
        .ignore();
    }
  }

  /* ------------------------ permission-pair rules -------------------- */

  /* permissions (allow) a role grants directly */
  private async rolePermissionCodes(roleId: string): Promise<string[]> {
    const rows = await this.db()('sec_role_permissions as rp')
      .withSchema(APP)
      .join('sec_permissions as p', 'p.id', 'rp.permission_id')
      .where({ 'rp.role_id': roleId, 'rp.effect': 'allow' })
      .select<{ code: string }[]>('p.code');

    return rows.map((row) => row.code);
  }

  private async userAllowCodes(userId: string): Promise<Set<string>> {
    const context = await this.authorizationContext.getContext(userId);
    const allowed = new Set<string>();

    for (const assignment of context.assignments) {
      for (const grant of assignment.permissions) {
        if (grant.effect === 'allow') {
          allowed.add(grant.code);
        }
      }
    }

    return allowed;
  }

  private async pairRules(): Promise<SodRuleRow[]> {
    return (await this.activeRules()).filter(
      (rule) => rule.rule_type === 'permission_pair',
    );
  }

  /* giving `roleId` to `userId` must not create a conflicting pair */
  async checkRoleAssignment(
    userId: string,
    roleId: string,
    actor: { id: string; name: string },
    ip: string | null,
  ): Promise<void> {
    const rules = await this.pairRules();

    if (rules.length === 0) {
      return;
    }

    const current = await this.userAllowCodes(userId);
    const added = new Set(await this.rolePermissionCodes(roleId));
    const result = new Set([...current, ...added]);

    for (const rule of rules) {
      const a = rule.permission_a as string;
      const b = rule.permission_b as string;
      const adds = added.has(a) || added.has(b);

      if (adds && result.has(a) && result.has(b)) {
        await this.reject(rule, actor, userId, ip, { role_id: roleId });
      }
    }
  }

  /* one role may not hold both permissions of a pair */
  async checkRolePermissions(
    roleId: string,
    codes: string[],
    actor: { id: string; name: string },
    ip: string | null,
  ): Promise<void> {
    const set = new Set(codes);

    for (const rule of await this.pairRules()) {
      if (
        set.has(rule.permission_a as string) &&
        set.has(rule.permission_b as string)
      ) {
        await this.reject(rule, actor, null, ip, { role_id: roleId });
      }
    }
  }

  private async reject(
    rule: SodRuleRow,
    actor: { id: string; name: string },
    targetUserId: string | null,
    ip: string | null,
    details: Record<string, unknown>,
  ): Promise<void> {
    const outcome = rule.mode === 'block' ? 'blocked' : 'warned';

    await this.recordViolation(rule, outcome, actor, targetUserId, null, null, {
      ...details,
      permission_a: rule.permission_a,
      permission_b: rule.permission_b,
    });
    await this.audit.record({
      module: 'SEC',
      action: 'security.sod.violation',
      entityType: 'sod_rule',
      entityId: rule.code,
      actorUserId: actor.id,
      actorName: actor.name,
      severity: outcome === 'blocked' ? 'critical' : 'warning',
      details: { outcome, target_user_id: targetUserId, ...details },
      ip,
    });

    if (rule.mode === 'block') {
      throw new ForbiddenException({
        code: 'SOD_VIOLATION',
        message: rule.name,
        rule_code: rule.code,
      });
    }
  }

  /* every active user who holds both permissions of an active pair rule */
  async scanConflicts(): Promise<SodConflict[]> {
    const rules = await this.pairRules();

    if (rules.length === 0) {
      return [];
    }

    const users = await this.db()('sec_users')
      .withSchema(APP)
      .where({ status: 'active' })
      .select<UserLookup[]>('id', 'username', 'full_name');
    const out: SodConflict[] = [];

    for (const user of users) {
      const allowed = await this.userAllowCodes(user.id);

      for (const rule of rules) {
        if (
          allowed.has(rule.permission_a as string) &&
          allowed.has(rule.permission_b as string)
        ) {
          out.push({
            rule_code: rule.code,
            user_id: user.id,
            username: user.username,
            full_name: user.full_name,
            permission_a: rule.permission_a as string,
            permission_b: rule.permission_b as string,
          });
        }
      }
    }

    return out;
  }

  /* ---------------------------- violations --------------------------- */

  private async recordViolation(
    rule: SodRuleRow,
    outcome: 'blocked' | 'warned',
    actor: { id: string },
    targetUserId: string | null,
    entityKey: string | null,
    action: string | null,
    details: unknown,
  ): Promise<void> {
    await this.db()('sec_sod_violations')
      .withSchema(APP)
      .insert({
        rule_id: rule.id,
        rule_code: rule.code,
        rule_type: rule.rule_type,
        outcome,
        actor_user_id: actor.id,
        target_user_id: targetUserId,
        entity_key: entityKey,
        action,
        details: JSON.stringify(details),
      });
  }

  async violations(query: {
    rule_code?: string;
    outcome?: string;
    actor_user_id?: string;
    page: number;
    limit: number;
  }): Promise<{
    items: SodViolationRow[];
    total: number;
    page: number;
    limit: number;
  }> {
    const build = () => {
      const q = this.db()('sec_sod_violations').withSchema(APP);

      if (query.rule_code) void q.where('rule_code', query.rule_code);
      if (query.outcome) void q.where('outcome', query.outcome);
      if (query.actor_user_id)
        void q.where('actor_user_id', query.actor_user_id);

      return q;
    };
    const [items, count] = await Promise.all([
      build()
        .select<SodViolationRow[]>('*')
        .orderBy('occurred_at', 'desc')
        .limit(query.limit)
        .offset((query.page - 1) * query.limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return {
      items,
      total: Number(count?.count ?? 0),
      page: query.page,
      limit: query.limit,
    };
  }
}
