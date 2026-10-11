import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * RCP part B-0 — kitchen / recipe settings (one row).
 * Project decisions (2026-10-11): the values are set from the setup
 * screen, not fixed in code:
 * - approver_role_codes: roles allowed to approve a new recipe or a
 *   recipe change (the requester never approves his own request);
 * - food cost % thresholds (FR-RCP-009, SRS defaults 30 / 40);
 * - substitute cost increase % that needs approval (FR-RCP-013);
 * - declared vs actual yield gap (percentage points) that shows a
 *   warning (FR-RCP-002, SRS default 10).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('rcp_settings', (table) => {
      table.smallint('id').primary().defaultTo(1);
      table
        .specificType('approver_role_codes', 'varchar(50)[]')
        .notNullable()
        .defaultTo(
          knex.raw(`ARRAY['OWNER', 'KITCHEN_MANAGER']::varchar(50)[]`),
        );
      table.decimal('food_cost_warning_pct', 5, 2).notNullable().defaultTo(30);
      table.decimal('food_cost_critical_pct', 5, 2).notNullable().defaultTo(40);
      table
        .decimal('substitute_approval_pct', 5, 2)
        .notNullable()
        .defaultTo(10);
      table
        .decimal('yield_variance_warning_pts', 5, 2)
        .notNullable()
        .defaultTo(10);
      table.uuid('updated_by').nullable();
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_settings
    ADD CONSTRAINT chk_rcp_settings_single CHECK (id = 1),
    ADD CONSTRAINT chk_rcp_settings_approvers CHECK (cardinality(approver_role_codes) > 0),
    ADD CONSTRAINT chk_rcp_settings_food_cost
      CHECK (food_cost_warning_pct > 0 AND food_cost_critical_pct <= 100
             AND food_cost_warning_pct <= food_cost_critical_pct),
    ADD CONSTRAINT chk_rcp_settings_pcts
      CHECK (substitute_approval_pct BETWEEN 0 AND 100
             AND yield_variance_warning_pts BETWEEN 0 AND 100)
  `);

  await knex('rcp_settings').withSchema(APP_SCHEMA).insert({ id: 1 });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('rcp_settings');
}
