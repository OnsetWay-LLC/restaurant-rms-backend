import type { Knex } from 'knex';

const APP = 'app';

/*
 * Branch store (ستور الفرع): a small restaurant has no warehouse, only
 * shelves inside the restaurant. It is a warehouse row of type 'store'
 * that belongs to one branch, with its own shelves. It is not counted
 * in the warehouse limit. Branches that have no warehouse yet get one.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP}.warehouses DROP CONSTRAINT IF EXISTS chk_warehouses_type;
    ALTER TABLE ${APP}.warehouses
      ADD CONSTRAINT chk_warehouses_type
      CHECK (warehouse_type IN ('parent', 'child', 'store'));

    ALTER TABLE ${APP}.warehouses DROP CONSTRAINT IF EXISTS chk_warehouses_branch_assignment;
    ALTER TABLE ${APP}.warehouses
      ADD CONSTRAINT chk_warehouses_branch_assignment
      CHECK (
        (warehouse_type = 'parent' AND branch_id IS NULL)
        OR (warehouse_type IN ('child', 'store') AND branch_id IS NOT NULL)
      );
  `);

  // One store per branch at most (active ones).
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_warehouses_branch_store
      ON ${APP}.warehouses (branch_id)
      WHERE warehouse_type = 'store' AND archived_at IS NULL
  `);

  // Backfill: branches with no warehouse at all get a store + a shelf.
  await knex.raw(`
    WITH missing AS (
      SELECT b.id AS branch_id, b.restaurant_profile_id, b.code,
             gen_random_uuid() AS wh_id
      FROM ${APP}.branches b
      WHERE b.archived_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ${APP}.warehouses w
          WHERE w.branch_id = b.id AND w.archived_at IS NULL AND w.is_system = false
        )
    ), ins AS (
      INSERT INTO ${APP}.warehouses
        (id, restaurant_profile_id, branch_id, code, name, warehouse_type,
         storage_kind, costing_method, status, is_active)
      SELECT wh_id, restaurant_profile_id, branch_id, left('STORE-' || code, 30),
             'ستور الفرع', 'store', 'general', 'weighted_average', 'active', true
      FROM missing
      WHERE NOT EXISTS (
        SELECT 1 FROM ${APP}.warehouses x
        WHERE x.restaurant_profile_id = missing.restaurant_profile_id
          AND x.code = left('STORE-' || missing.code, 30)
      )
      RETURNING id
    )
    INSERT INTO ${APP}.whs_locations (id, warehouse_id, code, name, is_active)
    SELECT gen_random_uuid(), id, 'MAIN', 'الرف الرئيسي', true FROM ins
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP INDEX IF EXISTS ${APP}.uq_warehouses_branch_store;
    ALTER TABLE ${APP}.warehouses DROP CONSTRAINT IF EXISTS chk_warehouses_branch_assignment;
    ALTER TABLE ${APP}.warehouses DROP CONSTRAINT IF EXISTS chk_warehouses_type;
    ALTER TABLE ${APP}.warehouses
      ADD CONSTRAINT chk_warehouses_type CHECK (warehouse_type IN ('parent', 'child'));
    ALTER TABLE ${APP}.warehouses
      ADD CONSTRAINT chk_warehouses_branch_assignment CHECK (
        (warehouse_type = 'parent' AND branch_id IS NULL)
        OR (warehouse_type = 'child' AND branch_id IS NOT NULL));
  `);
}
