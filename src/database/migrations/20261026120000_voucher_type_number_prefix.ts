import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * Checklist item #2 (owner, 2026-10-26) — each voucher type may set
 * its own numbering prefix from setup (e.g. a "KITCHEN_ISSUE" type
 * numbered KIT-BR01-000001 instead of OUT-BR01-000001). With no
 * prefix set, numbering stays IN-/OUT- by direction — old behaviour,
 * unaffected, so existing sequences keep counting exactly as before.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('inv_voucher_types', (t) => {
      t.string('number_prefix', 10).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_voucher_types
    ADD CONSTRAINT chk_inv_voucher_types_number_prefix
      CHECK (number_prefix IS NULL OR number_prefix ~ '^[A-Z0-9]{2,10}$')
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.inv_voucher_types
    DROP CONSTRAINT chk_inv_voucher_types_number_prefix
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('inv_voucher_types', (t) => {
      t.dropColumn('number_prefix');
    });
}
