import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * ACC-ENT (owner decision 2026-10-22): a branch can inherit the
 * mother's chart when the mother is semi-auto too, not only scratch.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_books
    DROP CONSTRAINT IF EXISTS chk_acc_books_linked,
    ADD CONSTRAINT chk_acc_books_linked CHECK (
      NOT linked_to_mother OR mode IN ('semi', 'scratch')
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_books
    DROP CONSTRAINT IF EXISTS chk_acc_books_linked,
    ADD CONSTRAINT chk_acc_books_linked CHECK (
      NOT linked_to_mother OR mode = 'scratch'
    )
  `);
}
