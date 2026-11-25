import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../../auth/authorization/data-scope';
import type { DataScope } from '../../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../../database/database.service';
import { OrgAuditService } from '../common/org-audit.service';
import { OrgNotifyService } from '../common/org-notify.service';
import {
  APP,
  addDays,
  assertIsoDay,
  requireActiveBranch,
  requireBranch,
  restaurantToday,
} from '../common/org.util';
import type { Db } from '../common/org.util';
import type {
  BulkActivationDto,
  CreateActivationDto,
  ListActivationsQueryDto,
  UpdateActivationDto,
} from '../dto/org-ext.dto';
import { OrgSettingsService } from '../settings/org-settings.service';

export interface ActivationView {
  id: string;
  branch_id: string;
  branch_name: string;
  module_code: string;
  activated_from: string;
  activated_to: string | null;
  status: 'active' | 'expired' | 'revoked';
  /* active now / scheduled (starts later) / expired / revoked */
  phase: 'active' | 'scheduled' | 'expired' | 'revoked';
  notes: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface BulkActivationResult {
  created: ActivationView[];
  skipped: { branch_id: string; module_code: string; reason: string }[];
}

export interface GuardResult {
  allowed: boolean;
  code: 'OK' | 'MODULE_NOT_ACTIVE' | 'PERIOD_CLOSED';
  message: string | null;
  branch_id: string;
  module_code: string;
  date: string;
  activation_enforced: boolean;
}

interface ActivationRow {
  id: string;
  branch_id: string;
  branch_name: string;
  module_code: string;
  activated_from: string;
  activated_to: string | null;
  status: 'active' | 'expired' | 'revoked';
  notes: string | null;
  created_at: Date;
  updated_at: Date | null;
}

const COLUMNS = [
  'a.id',
  'a.branch_id',
  'b.name as branch_name',
  'a.module_code',
  'a.activated_from',
  'a.activated_to',
  'a.status',
  'a.notes',
  'a.created_at',
  'a.updated_at',
];

const FAR = '9999-12-31';

/*
 * FR-ORG-020 / FR-ORG-017 / BR-ORG-15 / BR-ORG-18 - a module is active for
 * a branch only inside a dated activation (default deny), and the posting
 * guard answers "may this module post for this branch on this date"
 * (activation + closed period).
 *
 * The switch org_settings.enforce_activation is OFF by default so existing
 * modules keep working until the owner has entered the activations; the
 * check() / assertAllowed() methods are exported for the modules to call.
 */
@Injectable()
export class ActivationService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: OrgAuditService,
    private readonly notify: OrgNotifyService,
    private readonly settings: OrgSettingsService,
  ) {}

  /* ------------------------------ guard ------------------------------- */

  async check(
    branchId: string,
    moduleCode: string,
    date?: string,
    db?: Db,
  ): Promise<GuardResult> {
    const connection = db ?? this.databaseService.getConnection();
    const day = date ?? (await restaurantToday(connection));

    assertIsoDay(day, 'date');

    const settings = await this.settings.get(connection);
    const base = {
      branch_id: branchId,
      module_code: moduleCode,
      date: day,
      activation_enforced: settings.enforce_activation,
    };

    if (settings.enforce_activation) {
      const active = await connection('org_module_activations')
        .withSchema(APP)
        .select('id')
        .where({
          branch_id: branchId,
          module_code: moduleCode,
          status: 'active',
        })
        .where('activated_from', '<=', day)
        .where((inner) => {
          void inner
            .whereNull('activated_to')
            .orWhere('activated_to', '>=', day);
        })
        .first<{ id: string }>();

      if (!active) {
        return {
          ...base,
          allowed: false,
          code: 'MODULE_NOT_ACTIVE',
          message: `Module ${moduleCode} is not active for this branch on ${day}.`,
        };
      }
    }

    const closed = await connection('acc_periods')
      .withSchema(APP)
      .select('id')
      .where({ status: 'closed' })
      .where('start_date', '<=', day)
      .where('end_date', '>=', day)
      .first<{ id: string }>();

    if (closed) {
      return {
        ...base,
        allowed: false,
        code: 'PERIOD_CLOSED',
        message: `The accounting period of ${day} is closed.`,
      };
    }

    /* Z2_FIN / BR-ORG-13: the branch itself closed that period */
    const branchClosed = await connection('org_period_closures as c')
      .withSchema(APP)
      .join('acc_periods as p', 'p.id', 'c.period_id')
      .where({ 'c.branch_id': branchId, 'c.status': 'closed' })
      .where('p.start_date', '<=', day)
      .where('p.end_date', '>=', day)
      .first<{ id: string }>('c.id');

    if (branchClosed) {
      return {
        ...base,
        allowed: false,
        code: 'PERIOD_CLOSED',
        message: `The accounting period of ${day} is closed for this branch.`,
      };
    }

    return { ...base, allowed: true, code: 'OK', message: null };
  }

  /* throws 403 MODULE_NOT_ACTIVE / 409 PERIOD_CLOSED for the calling module */
  async assertAllowed(
    branchId: string,
    moduleCode: string,
    date?: string,
    db?: Db,
  ): Promise<void> {
    const result = await this.check(branchId, moduleCode, date, db);

    if (result.allowed) return;

    if (result.code === 'MODULE_NOT_ACTIVE') {
      throw new ForbiddenException({
        code: 'MODULE_NOT_ACTIVE',
        message: result.message,
        branch_id: branchId,
        module_code: moduleCode,
      });
    }

    throw new ConflictException({
      code: 'PERIOD_CLOSED',
      message: result.message,
      branch_id: branchId,
    });
  }

  /* ----------------------------- activations --------------------------- */

  async create(
    dto: CreateActivationDto,
    actorUserId: string,
  ): Promise<ActivationView> {
    const knex = this.databaseService.getConnection();
    const id = await knex.transaction((trx) =>
      this.createIn(trx, dto, actorUserId),
    );

    return this.get(id);
  }

  async bulk(
    dto: BulkActivationDto,
    actorUserId: string,
  ): Promise<BulkActivationResult> {
    const knex = this.databaseService.getConnection();
    const result: BulkActivationResult = { created: [], skipped: [] };

    for (const branchId of dto.branch_ids) {
      for (const moduleCode of dto.module_codes) {
        try {
          const id = await knex.transaction((trx) =>
            this.createIn(
              trx,
              {
                branch_id: branchId,
                module_code: moduleCode,
                activated_from: dto.activated_from,
                activated_to: dto.activated_to,
              },
              actorUserId,
            ),
          );

          result.created.push(await this.get(id));
        } catch (error) {
          result.skipped.push({
            branch_id: branchId,
            module_code: moduleCode,
            reason:
              (
                error as { getResponse?: () => { code?: string } }
              ).getResponse?.()?.code ?? 'ERROR',
          });
        }
      }
    }

    return result;
  }

  async update(
    id: string,
    dto: UpdateActivationDto,
    actorUserId: string,
  ): Promise<ActivationView> {
    const before = await this.get(id);
    const knex = this.databaseService.getConnection();
    const today = await restaurantToday(knex);
    const patch: Record<string, unknown> = {};

    if (before.status === 'revoked') {
      throw new ConflictException({
        code: 'ACTIVATION_REVOKED',
        message: 'A revoked activation cannot be changed. Create a new one.',
      });
    }

    let newTo = before.activated_to;

    if (dto.activated_to !== undefined) {
      if (dto.activated_to === '') {
        newTo = null;
      } else {
        assertIsoDay(dto.activated_to, 'activated_to');
        newTo = dto.activated_to;
      }

      if (newTo !== null && newTo < before.activated_from) {
        throw new UnprocessableEntityException({
          code: 'ACTIVATION_DATES_INVALID',
          message: 'activated_to cannot be before activated_from.',
        });
      }

      patch.activated_to = newTo;
      patch.expiry_notified_at = null;

      if (before.status === 'expired' && (newTo === null || newTo >= today)) {
        patch.status = 'active';
      }
    }

    if (dto.notes !== undefined) patch.notes = dto.notes.trim() || null;

    if (Object.keys(patch).length === 0) {
      throw new UnprocessableEntityException({
        code: 'ACTIVATION_UPDATE_EMPTY',
        message: 'Send at least one field to change.',
      });
    }

    await knex.transaction(async (trx) => {
      if (patch.status === 'active' || dto.activated_to !== undefined) {
        await this.assertNoOverlap(
          trx,
          before.branch_id,
          before.module_code,
          before.activated_from,
          newTo,
          id,
        );
      }

      await trx('org_module_activations')
        .withSchema(APP)
        .where({ id })
        .update({ ...patch, updated_at: trx.fn.now() });

      await this.audit.record(trx, {
        entity: 'module_activation',
        entityId: id,
        eventType: 'module_activation_changed',
        branchId: before.branch_id,
        before: {
          activated_to: before.activated_to,
          status: before.status,
        },
        after: patch,
        actorUserId,
      });
    });

    return this.get(id);
  }

  async revoke(id: string, actorUserId: string): Promise<ActivationView> {
    const before = await this.get(id);
    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      const changed = await trx('org_module_activations')
        .withSchema(APP)
        .where({ id })
        .whereIn('status', ['active', 'expired'])
        .update({ status: 'revoked', updated_at: trx.fn.now() });

      if (changed === 0) {
        throw new ConflictException({
          code: 'ACTIVATION_REVOKED',
          message: 'The activation is already revoked.',
        });
      }

      await this.audit.record(trx, {
        entity: 'module_activation',
        entityId: id,
        eventType: 'module_activation_revoked',
        branchId: before.branch_id,
        before: { status: before.status },
        actorUserId,
      });
    });

    return this.get(id);
  }

  async list(
    query: ListActivationsQueryDto,
    scope: DataScope,
  ): Promise<ActivationView[]> {
    const knex = this.databaseService.getConnection();
    const today = await restaurantToday(knex);
    const builder = this.query(knex).select<ActivationRow[]>(COLUMNS);

    applyBranchScope(builder, 'a.branch_id', scope);

    if (query.branch_id) builder.where('a.branch_id', query.branch_id);

    if (query.module_code) builder.where('a.module_code', query.module_code);

    if (query.status) builder.where('a.status', query.status);

    const rows = await builder
      .orderBy('a.branch_id', 'asc')
      .orderBy('a.module_code', 'asc')
      .orderBy('a.activated_from', 'desc');

    return rows.map((row) => this.toView(row, today));
  }

  async get(id: string): Promise<ActivationView> {
    const knex = this.databaseService.getConnection();
    const row = await this.query(knex)
      .select<ActivationRow[]>(COLUMNS)
      .where('a.id', id)
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'ACTIVATION_NOT_FOUND',
        message: 'Activation was not found.',
      });
    }

    return this.toView(row, await restaurantToday(knex));
  }

  /*
   * Daily job: expire what ended, warn before the end (once per end date).
   */
  async runDaily(): Promise<{ expired: number; warned: number }> {
    const knex = this.databaseService.getConnection();
    const today = await restaurantToday(knex);
    const settings = await this.settings.get();
    const expiring = await knex('org_module_activations as a')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'a.branch_id')
      .select<
        { id: string; branch_id: string; module_code: string; name: string }[]
      >('a.id', 'a.branch_id', 'a.module_code', 'b.name')
      .where('a.status', 'active')
      .where('a.activated_to', '<', today);

    for (const row of expiring) {
      await knex.transaction(async (trx) => {
        const changed = await trx('org_module_activations')
          .withSchema(APP)
          .where({ id: row.id, status: 'active' })
          .update({ status: 'expired', updated_at: trx.fn.now() });

        if (changed === 0) return;

        await this.audit.record(trx, {
          entity: 'module_activation',
          entityId: row.id,
          eventType: 'module_activation_expired',
          branchId: row.branch_id,
          actorUserId: null,
        });
      });

      await this.notify.send({
        type: 'org.activation.expired',
        params: { branch: row.name, module: row.module_code },
        entity: {
          kind: 'org_module_activation',
          id: row.id,
          label: row.module_code,
        },
        permissionCodes: ['org.activation.configure'],
        dedupeKey: `org-act-expired-${row.id}`,
      });
    }

    const soon = await knex('org_module_activations as a')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'a.branch_id')
      .select<
        {
          id: string;
          branch_id: string;
          module_code: string;
          name: string;
          activated_to: string;
        }[]
      >('a.id', 'a.branch_id', 'a.module_code', 'b.name', 'a.activated_to')
      .where('a.status', 'active')
      .whereNull('a.expiry_notified_at')
      .where('a.activated_to', '>=', today)
      .where(
        'a.activated_to',
        '<=',
        addDays(today, settings.activation_notice_days),
      );

    for (const row of soon) {
      await knex('org_module_activations')
        .withSchema(APP)
        .where({ id: row.id })
        .update({ expiry_notified_at: knex.fn.now() });

      await this.notify.send({
        type: 'org.activation.expiring',
        params: {
          branch: row.name,
          module: row.module_code,
          activated_to: row.activated_to,
        },
        entity: {
          kind: 'org_module_activation',
          id: row.id,
          label: row.module_code,
        },
        permissionCodes: [
          'org.activation.configure',
          'org.consolidation.generate',
        ],
        dedupeKey: `org-act-expiring-${row.id}-${row.activated_to}`,
      });
    }

    return { expired: expiring.length, warned: soon.length };
  }

  /* ------------------------------- helpers ----------------------------- */

  private async createIn(
    trx: Knex.Transaction,
    dto: CreateActivationDto,
    actorUserId: string,
  ): Promise<string> {
    assertIsoDay(dto.activated_from, 'activated_from');

    if (dto.activated_to) {
      assertIsoDay(dto.activated_to, 'activated_to');

      if (dto.activated_to < dto.activated_from) {
        throw new UnprocessableEntityException({
          code: 'ACTIVATION_DATES_INVALID',
          message: 'activated_to cannot be before activated_from.',
        });
      }
    }

    const branch = requireActiveBranch(await requireBranch(trx, dto.branch_id));
    const to = dto.activated_to ?? null;

    await this.assertNoOverlap(
      trx,
      branch.id,
      dto.module_code,
      dto.activated_from,
      to,
      null,
    );

    const today = await restaurantToday(trx);
    const [row] = await trx('org_module_activations')
      .withSchema(APP)
      .insert({
        branch_id: branch.id,
        module_code: dto.module_code,
        activated_from: dto.activated_from,
        activated_to: to,
        status: to !== null && to < today ? 'expired' : 'active',
        notes: dto.notes?.trim() || null,
        created_by: actorUserId,
      })
      .returning<{ id: string }[]>('id');

    await this.audit.record(trx, {
      entity: 'module_activation',
      entityId: row.id,
      eventType: 'module_activation_changed',
      branchId: branch.id,
      after: {
        module_code: dto.module_code,
        activated_from: dto.activated_from,
        activated_to: to,
      },
      actorUserId,
    });

    return row.id;
  }

  private async assertNoOverlap(
    db: Db,
    branchId: string,
    moduleCode: string,
    from: string,
    to: string | null,
    ignoreId: string | null,
  ): Promise<void> {
    const builder = db('org_module_activations')
      .withSchema(APP)
      .select('id')
      .where({ branch_id: branchId, module_code: moduleCode })
      .whereIn('status', ['active'])
      .where('activated_from', '<=', to ?? FAR)
      .where((inner) => {
        void inner
          .whereNull('activated_to')
          .orWhere('activated_to', '>=', from);
      });

    if (ignoreId) builder.whereNot({ id: ignoreId });

    if (await builder.first()) {
      throw new ConflictException({
        code: 'ACTIVATION_OVERLAP',
        message:
          'An active activation of this module already covers part of this period for the branch.',
        branch_id: branchId,
        module_code: moduleCode,
      });
    }
  }

  private query(knex: Knex): Knex.QueryBuilder {
    return knex('org_module_activations as a')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'a.branch_id');
  }

  private toView(row: ActivationRow, today: string): ActivationView {
    let phase: ActivationView['phase'] = 'active';

    if (row.status === 'revoked') phase = 'revoked';
    else if (row.status === 'expired') phase = 'expired';
    else if (row.activated_from > today) phase = 'scheduled';

    return { ...row, phase };
  }
}
