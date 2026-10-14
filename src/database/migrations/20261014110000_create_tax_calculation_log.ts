import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * TAX part T-2 — tax calculation log (FR-TAX-011, BR-TAX-15).
 * Every tax.compute call is stored with its full input and output.
 * Append-only: a trigger refuses UPDATE / DELETE for every role.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('tax_calculation_log', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');
      table.string('channel', 20).notNullable();
      table.string('source_document_type', 40).notNullable();
      table.string('source_document_id', 100).nullable();
      table.date('tax_date').notNullable();
      table.string('currency_code', 3).notNullable();
      table.jsonb('request_payload').notNullable();
      table.jsonb('response_payload').notNullable();
      table.jsonb('breakdown').notNullable();
      table.decimal('raw_amount', 18, 4).notNullable();
      table.decimal('rounded_amount', 18, 4).notNullable();
      table.decimal('rounding_adjustment', 18, 4).notNullable();
      table.boolean('estimated').notNullable().defaultTo(false);
      table.timestamp('client_occurred_at', { useTz: true }).nullable();
      table
        .timestamp('server_received_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.uuid('created_by').nullable();
      table.index(
        ['branch_id', 'server_received_at'],
        'idx_tax_calc_log_branch_time',
      );
      table.index(
        ['source_document_type', 'source_document_id'],
        'idx_tax_calc_log_source',
      );
    });

  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${APP_SCHEMA}.tax_calculation_log_append_only()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'tax_calculation_log is append-only (BR-TAX-15)'
        USING ERRCODE = 'insufficient_privilege';
    END;
    $$;

    CREATE TRIGGER trg_tax_calculation_log_append_only
    BEFORE UPDATE OR DELETE ON ${APP_SCHEMA}.tax_calculation_log
    FOR EACH ROW EXECUTE FUNCTION ${APP_SCHEMA}.tax_calculation_log_append_only();

    CREATE TRIGGER trg_tax_calculation_log_no_truncate
    BEFORE TRUNCATE ON ${APP_SCHEMA}.tax_calculation_log
    FOR EACH STATEMENT EXECUTE FUNCTION ${APP_SCHEMA}.tax_calculation_log_append_only();
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('tax_calculation_log');
  await knex.raw(
    `DROP FUNCTION IF EXISTS ${APP_SCHEMA}.tax_calculation_log_append_only()`,
  );
}
