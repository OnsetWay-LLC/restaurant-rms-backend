import type { Knex } from 'knex';

/* A3: "how to prepare" on the spec card, by language. */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE app.rcp_spec_cards
      ADD COLUMN IF NOT EXISTS preparation_steps jsonb NOT NULL DEFAULT '{}'::jsonb;
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    `ALTER TABLE app.rcp_spec_cards DROP COLUMN IF EXISTS preparation_steps;`,
  );
}
