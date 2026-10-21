import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * ACC-FX — multi-currency accounting (decisions 17–19, FR-ORG-019,
 * BR-GEN-06, BR-ACC-10):
 * - org_exchange_rates: daily rates (manual or free API), the only
 *   source the posting uses;
 * - acc_fx_rate_snapshots: the rate a posting used (never recomputed);
 * - journal lines keep the original amount and currency, debit / credit
 *   stay in the restaurant (base) currency. NULL = base currency, so
 *   existing posted rows need no update (they are write-protected).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('org_exchange_rates', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      /* 1 from_currency = rate to_currency */
      t.string('from_currency_code', 3).notNullable();
      t.string('to_currency_code', 3).notNullable();
      t.decimal('rate', 18, 8).notNullable();
      t.date('rate_date').notNullable();
      t.string('source', 10).notNullable();
      t.timestamp('fetched_at', { useTz: true }).nullable();
      t.uuid('created_by').nullable();
      t.timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.uuid('updated_by').nullable();
      t.timestamp('updated_at', { useTz: true }).nullable();
      t.unique(['from_currency_code', 'to_currency_code', 'rate_date'], {
        indexName: 'uq_org_exchange_rates_pair_date',
      });
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.org_exchange_rates
    ADD CONSTRAINT chk_org_exchange_rates_values CHECK (
      rate > 0
      AND from_currency_code <> to_currency_code
      AND source IN ('manual', 'api')
    )
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('acc_fx_rate_snapshots', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('exchange_rate_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.org_exchange_rates`)
        .onDelete('SET NULL');
      /* 1 from_currency = rate base currency (inverse already applied) */
      t.string('from_currency_code', 3).notNullable();
      t.string('to_currency_code', 3).notNullable();
      t.decimal('rate', 18, 8).notNullable();
      t.date('rate_date').notNullable();
      t.date('requested_date').notNullable();
      t.string('source', 10).notNullable();
      t.boolean('is_stale').notNullable().defaultTo(false);
      t.timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('acc_journal_lines', (t) => {
      t.string('currency_code', 3).nullable();
      t.decimal('original_debit', 18, 4).nullable();
      t.decimal('original_credit', 18, 4).nullable();
      t.decimal('fx_rate', 18, 8).nullable();
      t.uuid('fx_snapshot_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_fx_rate_snapshots`)
        .onDelete('RESTRICT');
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('acc_journal_entries', (t) => {
      /* at least one line in another currency */
      t.boolean('has_fx').notNullable().defaultTo(false);
      /* a rate older than the entry date was used (FR-ORG-019) */
      t.boolean('fx_is_stale').notNullable().defaultTo(false);
    });

  /* the FX flags of a posted entry are immutable too (BR-ACC-11) */
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${APP_SCHEMA}.acc_journal_entries_guard()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        IF OLD.status IN ('posted', 'reversed') THEN
          RAISE EXCEPTION 'JOURNAL_ENTRY_IMMUTABLE: posted entries cannot be deleted'
            USING ERRCODE = 'P0001';
        END IF;

        RETURN OLD;
      END IF;

      IF OLD.status = 'reversed' THEN
        RAISE EXCEPTION 'JOURNAL_ENTRY_IMMUTABLE: reversed entries cannot be changed'
          USING ERRCODE = 'P0001';
      END IF;

      IF OLD.status = 'posted' AND (
        NEW.status <> 'reversed'
        OR NEW.reversed_by_entry_id IS NULL
        OR (
          NEW.entry_number, NEW.entry_date, NEW.period_id, NEW.entry_type,
          NEW.description, NEW.source_module, NEW.source_event_id,
          NEW.total_debit, NEW.total_credit, NEW.reverses_entry_id,
          NEW.posted_at, NEW.posted_by, NEW.has_fx, NEW.fx_is_stale
        ) IS DISTINCT FROM (
          OLD.entry_number, OLD.entry_date, OLD.period_id, OLD.entry_type,
          OLD.description, OLD.source_module, OLD.source_event_id,
          OLD.total_debit, OLD.total_credit, OLD.reverses_entry_id,
          OLD.posted_at, OLD.posted_by, OLD.has_fx, OLD.fx_is_stale
        )
      ) THEN
        RAISE EXCEPTION 'JOURNAL_ENTRY_IMMUTABLE: posted entries can only be reversed'
          USING ERRCODE = 'P0001';
      END IF;

      RETURN NEW;
    END;
    $$
  `);

  await knex.raw(`
    CREATE INDEX idx_acc_journal_entries_fx_stale
      ON ${APP_SCHEMA}.acc_journal_entries (fx_is_stale) WHERE fx_is_stale
  `);

  await knex.schema.withSchema(APP_SCHEMA).alterTable('acc_settings', (t) => {
    /* on by default (2026-10-21): the day's rate is fetched at day start */
    t.boolean('fx_auto_fetch').notNullable().defaultTo(true);
    t.smallint('fx_fetch_interval_hours').notNullable().defaultTo(6);
    /* how old the last known rate may be before posting stops */
    t.smallint('fx_max_stale_days').notNullable().defaultTo(3);
    t.timestamp('fx_last_fetch_at', { useTz: true }).nullable();
    /* restaurant date of the last successful fetch */
    t.date('fx_last_fetch_date').nullable();
    t.string('fx_last_fetch_status', 10).nullable();
    t.string('fx_last_fetch_error', 500).nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_settings
    ADD CONSTRAINT chk_acc_settings_fx CHECK (
      fx_fetch_interval_hours BETWEEN 1 AND 24
      AND fx_max_stale_days BETWEEN 0 AND 30
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    `ALTER TABLE ${APP_SCHEMA}.acc_settings DROP CONSTRAINT IF EXISTS chk_acc_settings_fx`,
  );
  await knex.schema.withSchema(APP_SCHEMA).alterTable('acc_settings', (t) => {
    t.dropColumns(
      'fx_auto_fetch',
      'fx_fetch_interval_hours',
      'fx_max_stale_days',
      'fx_last_fetch_at',
      'fx_last_fetch_date',
      'fx_last_fetch_status',
      'fx_last_fetch_error',
    );
  });
  await knex.raw(
    `DROP INDEX IF EXISTS ${APP_SCHEMA}.idx_acc_journal_entries_fx_stale`,
  );
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${APP_SCHEMA}.acc_journal_entries_guard()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        IF OLD.status IN ('posted', 'reversed') THEN
          RAISE EXCEPTION 'JOURNAL_ENTRY_IMMUTABLE: posted entries cannot be deleted'
            USING ERRCODE = 'P0001';
        END IF;

        RETURN OLD;
      END IF;

      IF OLD.status = 'reversed' THEN
        RAISE EXCEPTION 'JOURNAL_ENTRY_IMMUTABLE: reversed entries cannot be changed'
          USING ERRCODE = 'P0001';
      END IF;

      IF OLD.status = 'posted' AND (
        NEW.status <> 'reversed'
        OR NEW.reversed_by_entry_id IS NULL
        OR (
          NEW.entry_number, NEW.entry_date, NEW.period_id, NEW.entry_type,
          NEW.description, NEW.source_module, NEW.source_event_id,
          NEW.total_debit, NEW.total_credit, NEW.reverses_entry_id,
          NEW.posted_at, NEW.posted_by
        ) IS DISTINCT FROM (
          OLD.entry_number, OLD.entry_date, OLD.period_id, OLD.entry_type,
          OLD.description, OLD.source_module, OLD.source_event_id,
          OLD.total_debit, OLD.total_credit, OLD.reverses_entry_id,
          OLD.posted_at, OLD.posted_by
        )
      ) THEN
        RAISE EXCEPTION 'JOURNAL_ENTRY_IMMUTABLE: posted entries can only be reversed'
          USING ERRCODE = 'P0001';
      END IF;

      RETURN NEW;
    END;
    $$
  `);
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('acc_journal_entries', (t) => {
      t.dropColumns('has_fx', 'fx_is_stale');
    });
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('acc_journal_lines', (t) => {
      t.dropColumns(
        'currency_code',
        'original_debit',
        'original_credit',
        'fx_rate',
        'fx_snapshot_id',
      );
    });
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('acc_fx_rate_snapshots');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('org_exchange_rates');
}
