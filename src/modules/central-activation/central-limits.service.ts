import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import { problem } from './central-problem';
import { typed } from './central-typed';

const APP = 'app';

export type Resource = 'users' | 'branches' | 'warehouses';
const RESOURCES: Resource[] = ['users', 'branches', 'warehouses'];

export type IdMap = Record<Resource, string[]>;

export interface Usage {
  measured_at: string;
  users: number;
  branches: number;
  warehouses: number;
  storage_bytes: number | null;
  database_bytes: number | null;
}

export interface LimitPlan {
  ok: boolean;
  to_pause: IdMap;
  keep: Partial<IdMap>;
  errors: Record<string, string[]>;
}

interface Candidate {
  id: string;
  protected: boolean;
}

const empty = (): IdMap => ({ users: [], branches: [], warehouses: [] });

/*
 * Usage and the downgrade rules, using the same counting as the limit
 * checks that already exist (users: active and not archived; branches: not
 * archived; warehouses: not system, not a branch store, not archived).
 *
 * A downgrade "pauses" what is over the new limit, reversibly:
 *   users      -> suspended (the OWNER is never paused)
 *   branches   -> archived  (the head office is never paused)
 *   warehouses -> archived
 * The owner chooses what to keep (`keep`); the rest is paused.
 */
@Injectable()
export class CentralLimitsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  async usage(): Promise<Usage> {
    const db = this.db;
    const counts = await Promise.all(
      RESOURCES.map((r) => this.candidates(db, r)),
    );

    let databaseBytes: number | null = null;

    try {
      const raw = await typed<{ rows: { size?: string }[] }>(
        db.raw('SELECT pg_database_size(current_database())::text AS size'),
      );

      databaseBytes = Number(raw.rows[0]?.size ?? 0);
    } catch {
      databaseBytes = null;
    }

    return {
      measured_at: new Date().toISOString(),
      users: counts[0].length,
      branches: counts[1].length,
      warehouses: counts[2].length,
      storage_bytes: null,
      database_bytes: databaseBytes,
    };
  }

  /* Dry run: what would have to be paused. Never writes. */
  async preview(
    limits: Record<Resource, number>,
    keep: Partial<IdMap> | null | undefined,
  ): Promise<LimitPlan> {
    return this.plan(this.db, limits, keep, false);
  }

  /* Applies a due downgrade; without a valid choice the newest are paused. */
  async enforce(
    limits: Record<Resource, number>,
    keep: Partial<IdMap> | null | undefined,
  ): Promise<{ plan: LimitPlan; paused: Record<Resource, number> }> {
    return this.db.transaction(async (trx) => {
      const plan = await this.plan(trx, limits, keep, true);

      if (!plan.ok) {
        throw problem(
          422,
          'validation_failed',
          'Invalid keep selection.',
          plan.errors,
        );
      }

      await this.pause(trx, plan.to_pause);

      return {
        plan,
        paused: {
          users: plan.to_pause.users.length,
          branches: plan.to_pause.branches.length,
          warehouses: plan.to_pause.warehouses.length,
        },
      };
    });
  }

  /*
   * For the "choose what to keep" screen of a downgrade: every active item
   * with a label, oldest first. protected = cannot be paused.
   */
  async keepCandidates(
    resource: Resource,
  ): Promise<{ id: string; label: string; protected: boolean }[]> {
    const db = this.db;
    const base = await this.candidates(db, resource);
    const ids = base.map((c) => c.id);

    if (ids.length === 0) return [];

    const table =
      resource === 'users'
        ? 'sec_users'
        : resource === 'branches'
          ? 'branches'
          : 'warehouses';

    const rows = (await db(table)
      .withSchema(APP)
      .select('*')
      .whereIn('id', ids)) as Record<string, unknown>[];

    const labelOf = (row: Record<string, unknown> | undefined): string => {
      if (!row) return '';

      for (const key of ['full_name', 'name', 'name_en', 'name_ar', 'code']) {
        const v = row[key];

        if (typeof v === 'string' && v.length > 0) return v;
      }

      return '';
    };

    const byId = new Map(rows.map((r) => [String(r.id), r]));

    return base.map((c) => ({
      id: c.id,
      label: labelOf(byId.get(c.id)),
      protected: c.protected,
    }));
  }

  /* ---------- the rules ---------- */

  private async plan(
    db: Knex,
    limits: Record<Resource, number>,
    keep: Partial<IdMap> | null | undefined,
    autoChoose: boolean,
  ): Promise<LimitPlan> {
    const out: LimitPlan = {
      ok: true,
      to_pause: empty(),
      keep: {},
      errors: {},
    };

    for (const resource of RESOURCES) {
      const limit = Math.max(0, Math.floor(Number(limits[resource])));
      const all = await this.candidates(db, resource);

      if (all.length <= limit) continue;

      const protectedIds = all.filter((c) => c.protected).map((c) => c.id);

      if (protectedIds.length > limit) {
        out.ok = false;
        out.errors[resource] = [
          `The limit is lower than the ${protectedIds.length} item(s) that cannot be paused.`,
        ];
        continue;
      }

      const chosen = keep?.[resource];
      let kept: string[];

      if (Array.isArray(chosen) && chosen.length > 0) {
        const known = new Set(all.map((c) => c.id));
        const unique = [...new Set(chosen.map(String))];

        if (unique.some((id) => !known.has(id))) {
          out.ok = false;
          out.errors[resource] = ['keep contains an unknown or inactive id.'];
          continue;
        }

        kept = [...new Set([...protectedIds, ...unique])];

        if (kept.length > limit) {
          out.ok = false;
          out.errors[resource] = [`keep must not exceed the limit (${limit}).`];
          continue;
        }
      } else {
        /* no choice made: keep the protected and the oldest */
        kept = [
          ...protectedIds,
          ...all
            .filter((c) => !c.protected)
            .map((c) => c.id)
            .slice(0, limit - protectedIds.length),
        ];

        if (!autoChoose) {
          out.ok = false;
          out.errors[resource] = [
            `Choose what to keep: ${all.length} are active and the limit is ${limit}.`,
          ];
        }
      }

      const keptSet = new Set(kept);

      out.keep[resource] = kept;
      out.to_pause[resource] = all
        .map((c) => c.id)
        .filter((id) => !keptSet.has(id));
    }

    return out;
  }

  /* Oldest first, so an automatic choice keeps the oldest. */
  private async candidates(db: Knex, resource: Resource): Promise<Candidate[]> {
    if (resource === 'users') {
      const rows = (await db('sec_users as u')
        .withSchema(APP)
        .select('u.id')
        .select(
          db.raw(
            `EXISTS (
               SELECT 1 FROM ${APP}.sec_user_scope_assignments a
                 JOIN ${APP}.sec_roles r ON r.id = a.role_id
                WHERE a.user_id = u.id AND r.code = 'OWNER'
                  AND a.effective_to IS NULL
             ) AS protected`,
          ),
        )
        .where('u.status', 'active')
        .whereNull('u.archived_at')
        .orderBy('u.created_at')) as Candidate[];

      return rows;
    }

    if (resource === 'branches') {
      /* the head office is free: it is not part of the plan limit */
      return (await db('branches')
        .withSchema(APP)
        .select('id', db.raw('false AS protected'))
        .where({ is_head_office: false })
        .whereNull('archived_at')
        .orderBy('created_at')) as Candidate[];
    }

    return (await db('warehouses')
      .withSchema(APP)
      .select('id', db.raw('false AS protected'))
      .where({ is_system: false })
      .whereNot('warehouse_type', 'store')
      .whereNull('archived_at')
      .orderBy('created_at')) as Candidate[];
  }

  private async pause(trx: Knex.Transaction, ids: IdMap): Promise<void> {
    const now = new Date();

    if (ids.users.length > 0) {
      await trx('sec_users').withSchema(APP).whereIn('id', ids.users).update({
        status: 'suspended',
        deactivated_at: now,
        deactivated_reason: 'subscription_limit',
        updated_at: now,
      });
    }

    if (ids.branches.length > 0) {
      await trx('branches')
        .withSchema(APP)
        .whereIn('id', ids.branches)
        .update({ status: 'inactive', archived_at: now, updated_at: now });
    }

    if (ids.warehouses.length > 0) {
      /* same steps as WarehousesRepository.archive */
      await trx('whs_locations')
        .withSchema(APP)
        .whereIn('warehouse_id', ids.warehouses)
        .whereNull('archived_at')
        .update({ archived_at: now, is_active: false, updated_at: now });

      await trx('inv_item_default_locations')
        .withSchema(APP)
        .whereIn('warehouse_id', ids.warehouses)
        .del();

      await trx('warehouses')
        .withSchema(APP)
        .whereIn('id', ids.warehouses)
        .update({ archived_at: now, is_active: false, updated_at: now });
    }
  }
}
