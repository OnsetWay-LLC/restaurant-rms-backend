import type { Knex } from 'knex';

/*
 * A license may allow 0 branches or 0 extra warehouses (the branch store is
 * free and outside the warehouse limit). The users limit stays > 0: an
 * install always has at least its owner.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.instance_limits
      DROP CONSTRAINT IF EXISTS chk_instance_limits_branches;
    ALTER TABLE app.instance_limits
      ADD CONSTRAINT chk_instance_limits_branches CHECK (branches_limit >= 0);

    ALTER TABLE app.instance_limits
      DROP CONSTRAINT IF EXISTS chk_instance_limits_warehouses;
    ALTER TABLE app.instance_limits
      ADD CONSTRAINT chk_instance_limits_warehouses CHECK (warehouses_limit >= 0);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    UPDATE app.instance_limits
      SET branches_limit = GREATEST(branches_limit, 1),
          warehouses_limit = GREATEST(warehouses_limit, 1);

    ALTER TABLE app.instance_limits
      DROP CONSTRAINT IF EXISTS chk_instance_limits_branches;
    ALTER TABLE app.instance_limits
      ADD CONSTRAINT chk_instance_limits_branches CHECK (branches_limit > 0);

    ALTER TABLE app.instance_limits
      DROP CONSTRAINT IF EXISTS chk_instance_limits_warehouses;
    ALTER TABLE app.instance_limits
      ADD CONSTRAINT chk_instance_limits_warehouses CHECK (warehouses_limit > 0);
  `);
}
