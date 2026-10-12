import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type { RecipeEvent, RecipeEventType } from './recipe-history.types';

const S = 'app';

/*
 * Every event of a recipe, from the data the recipe tables already keep.
 * (p.rid is the recipe id, from the WITH clause.)
 */
const EVENTS_SQL = `
  SELECT 'recipe_created' AS event_type, r.created_at AS occurred_at, r.created_by AS actor_user_id,
         NULL::uuid AS version_id, NULL::int AS version_no,
         jsonb_build_object('name', r.name, 'recipe_type', r.recipe_type, 'branch_id', r.branch_id) AS details
    FROM ${S}.rcp_recipes r WHERE r.id = (SELECT rid FROM p)
  UNION ALL
  SELECT 'recipe_archived', r.archived_at, r.updated_by, NULL, NULL, '{}'::jsonb
    FROM ${S}.rcp_recipes r WHERE r.id = (SELECT rid FROM p) AND r.archived_at IS NOT NULL
  UNION ALL
  SELECT 'branch_copy_created', c.created_at, c.created_by, NULL, NULL,
         jsonb_build_object('copy_recipe_id', c.id, 'branch_id', c.branch_id, 'branch_name', b.name)
    FROM ${S}.rcp_recipes c LEFT JOIN ${S}.branches b ON b.id = c.branch_id
   WHERE c.source_recipe_id = (SELECT rid FROM p)
  UNION ALL
  SELECT 'version_created', v.created_at, v.created_by, v.id, v.version_no, '{}'::jsonb
    FROM ${S}.rcp_recipe_versions v WHERE v.recipe_id = (SELECT rid FROM p)
  UNION ALL
  SELECT 'version_submitted', v.submitted_at, v.submitted_by, v.id, v.version_no, '{}'::jsonb
    FROM ${S}.rcp_recipe_versions v WHERE v.recipe_id = (SELECT rid FROM p) AND v.submitted_at IS NOT NULL
  UNION ALL
  SELECT 'version_rejected', COALESCE(v.updated_at, v.created_at), v.updated_by, v.id, v.version_no,
         jsonb_build_object('reason', v.rejection_reason)
    FROM ${S}.rcp_recipe_versions v
   WHERE v.recipe_id = (SELECT rid FROM p) AND v.rejection_reason IS NOT NULL AND v.status = 'draft'
  UNION ALL
  SELECT 'version_approved', v.approved_at, v.approved_by, v.id, v.version_no, '{}'::jsonb
    FROM ${S}.rcp_recipe_versions v WHERE v.recipe_id = (SELECT rid FROM p) AND v.approved_at IS NOT NULL
  UNION ALL
  SELECT 'spec_card_updated', s.updated_at, s.updated_by, v.id, v.version_no, '{}'::jsonb
    FROM ${S}.rcp_spec_cards s JOIN ${S}.rcp_recipe_versions v ON v.id = s.version_id
   WHERE v.recipe_id = (SELECT rid FROM p)
  UNION ALL
  SELECT 'substitute_added', x.created_at, x.created_by, NULL, NULL,
         jsonb_build_object('substitute_id', x.id, 'original_item_name', oi.name,
                            'substitute_item_name', si.name, 'status_now', x.status)
    FROM ${S}.rcp_recipe_substitutes x
    JOIN ${S}.inv_items oi ON oi.id = x.original_item_id
    JOIN ${S}.inv_items si ON si.id = x.substitute_item_id
   WHERE x.recipe_id = (SELECT rid FROM p)
  UNION ALL
  SELECT 'substitute_approved', x.approved_at, x.approved_by, NULL, NULL,
         jsonb_build_object('substitute_id', x.id, 'original_item_name', oi.name, 'substitute_item_name', si.name)
    FROM ${S}.rcp_recipe_substitutes x
    JOIN ${S}.inv_items oi ON oi.id = x.original_item_id
    JOIN ${S}.inv_items si ON si.id = x.substitute_item_id
   WHERE x.recipe_id = (SELECT rid FROM p) AND x.approved_by IS NOT NULL
  UNION ALL
  SELECT 'cost_snapshot', c.computed_at, c.computed_by, c.version_id, v.version_no,
         jsonb_build_object('reason', c.reason, 'cost_per_unit', c.cost_per_unit, 'cost_complete', c.cost_complete)
    FROM ${S}.rcp_cost_snapshots c JOIN ${S}.rcp_recipe_versions v ON v.id = c.version_id
   WHERE c.recipe_id = (SELECT rid FROM p)
  UNION ALL
  SELECT 'auto_86_setting', r.auto_86_updated_at, r.auto_86_updated_by, NULL, NULL,
         jsonb_build_object('enabled', r.auto_86_enabled)
    FROM ${S}.rcp_recipes r WHERE r.id = (SELECT rid FROM p) AND r.auto_86_updated_at IS NOT NULL
  UNION ALL
  SELECT 'auto_86_item', l.checked_at, NULL, NULL, NULL,
         jsonb_build_object('action', l.action_taken, 'branch_id', l.branch_id, 'branch_name', b.name,
                            'trigger', l.trigger, 'missing', l.missing)
    FROM ${S}.rcp_availability_check_log l JOIN ${S}.branches b ON b.id = l.branch_id
   WHERE l.recipe_id = (SELECT rid FROM p)
  UNION ALL
  SELECT 'batch_produced', p.produced_at, p.produced_by, p.version_id, v.version_no,
         jsonb_build_object('production_id', p.id, 'production_no', p.production_no,
                            'actual_qty', p.actual_qty, 'total_cost', p.total_cost)
    FROM ${S}.rcp_production_batches p JOIN ${S}.rcp_recipe_versions v ON v.id = p.version_id
   WHERE p.recipe_id = (SELECT rid FROM p)
`;

const LOCAL_DATE = `(e.occurred_at AT TIME ZONE COALESCE((SELECT timezone FROM ${S}.restaurant_profile LIMIT 1), 'UTC'))::date`;

/*
 * RCP B-4b — recipe change log (temporary, until the system audit log).
 */
@Injectable()
export class RecipeHistoryRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  async events(filters: {
    recipe_id: string;
    from?: string;
    to?: string;
    actor_user_id?: string;
    event_type?: RecipeEventType;
    limit: number;
    offset: number;
  }): Promise<{ items: RecipeEvent[]; total: number }> {
    const where: string[] = ['e.occurred_at IS NOT NULL'];
    const bindings: (string | number)[] = [filters.recipe_id];

    if (filters.from) {
      where.push(`${LOCAL_DATE} >= CAST(? AS date)`);
      bindings.push(filters.from);
    }
    if (filters.to) {
      where.push(`${LOCAL_DATE} <= CAST(? AS date)`);
      bindings.push(filters.to);
    }
    if (filters.actor_user_id) {
      where.push('e.actor_user_id = ?');
      bindings.push(filters.actor_user_id);
    }
    if (filters.event_type) {
      where.push('e.event_type = ?');
      bindings.push(filters.event_type);
    }

    bindings.push(filters.limit, filters.offset);

    const result = await this.knex.raw<{
      rows: (RecipeEvent & { total: string })[];
    }>(
      `WITH p AS (SELECT CAST(? AS uuid) AS rid),
            e AS (${EVENTS_SQL})
       SELECT e.*, COALESCE(u.full_name, u.username) AS actor_name, count(*) OVER () AS total
         FROM e LEFT JOIN ${S}.sec_users u ON u.id = e.actor_user_id
        WHERE ${where.join(' AND ')}
        ORDER BY e.occurred_at DESC, e.event_type
        LIMIT ? OFFSET ?`,
      bindings,
    );

    const rows = result.rows;

    return {
      items: rows.map((row) => ({
        event_type: row.event_type,
        occurred_at: row.occurred_at,
        actor_user_id: row.actor_user_id,
        actor_name: row.actor_name,
        version_id: row.version_id,
        version_no: row.version_no,
        details: row.details,
      })),
      total: Number(rows[0]?.total ?? 0),
    };
  }
}
