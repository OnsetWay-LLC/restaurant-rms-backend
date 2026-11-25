import type { Knex } from 'knex';

const APP = 'app';

/*
 * Branch stores are named after their branch («ستور فرع المطار»).
 * Only stores that still carry the default name are renamed.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    UPDATE ${APP}.warehouses w
    SET name = left('ستور ' || b.name, 150)
    FROM ${APP}.branches b
    WHERE w.branch_id = b.id
      AND w.warehouse_type = 'store'
      AND w.name = 'ستور الفرع'
  `);
}

export async function down(): Promise<void> {
  // names are not reverted
}
