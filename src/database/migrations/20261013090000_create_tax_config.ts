import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

const CHANNELS = `('dine_in', 'takeaway', 'delivery', 'drive_thru', 'kiosk', 'qr_order')`;

/*
 * TAX part T-1 — tax setup (FR-TAX-001 / 002 / 003 / 004 / 009 / 012).
 * Project decisions (2026-10-13), every value is entered by the owner,
 * nothing is fixed in code:
 * - tax groups (code, name, treatment) are entered by the owner;
 * - rates per group and country with effective dates (no overlap,
 *   never deleted — a not yet effective rate can be cancelled);
 * - one tax per line: the head office picks the basis (item → category
 *   or channel), the price mode (inclusive / exclusive) for all
 *   branches, the service charge and the tax period;
 * - a branch may only override its own rate (logged, shown to the
 *   head office);
 * - tax registration / commercial registration per branch.
 * Overlap is checked in the service under a row lock (btree_gist is
 * not installed).
 */
export async function up(knex: Knex): Promise<void> {
  /* ------------------------------ settings (one row) -------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('tax_settings', (table) => {
      table.smallint('id').primary().defaultTo(1);
      table.string('tax_basis', 10).nullable();
      table.boolean('price_includes_tax').nullable();
      table.boolean('service_charge_enabled').notNullable().defaultTo(false);
      table.decimal('service_charge_rate', 7, 4).nullable();
      table.boolean('service_charge_taxable').nullable();
      table.string('service_charge_treatment', 20).nullable();
      table
        .specificType('service_charge_channels', 'varchar(20)[]')
        .notNullable()
        .defaultTo(knex.raw(`'{}'::varchar(20)[]`));
      table.smallint('tax_period_months').nullable();
      table.date('tax_period_start_date').nullable();
      table.uuid('updated_by').nullable();
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.tax_settings
    ADD CONSTRAINT chk_tax_settings_single CHECK (id = 1),
    ADD CONSTRAINT chk_tax_settings_basis
      CHECK (tax_basis IS NULL OR tax_basis IN ('item', 'channel')),
    ADD CONSTRAINT chk_tax_settings_sc_rate
      CHECK (service_charge_rate IS NULL
             OR (service_charge_rate > 0 AND service_charge_rate <= 100)),
    ADD CONSTRAINT chk_tax_settings_sc_treatment
      CHECK (service_charge_treatment IS NULL
             OR service_charge_treatment IN ('revenue', 'staff_payable')),
    ADD CONSTRAINT chk_tax_settings_sc_complete
      CHECK (service_charge_enabled = false
             OR (service_charge_rate IS NOT NULL
                 AND service_charge_taxable IS NOT NULL
                 AND service_charge_treatment IS NOT NULL
                 AND cardinality(service_charge_channels) > 0)),
    ADD CONSTRAINT chk_tax_settings_sc_channels
      CHECK (service_charge_channels <@ ARRAY['dine_in', 'takeaway', 'delivery', 'drive_thru', 'kiosk', 'qr_order']::varchar(20)[]),
    ADD CONSTRAINT chk_tax_settings_period
      CHECK ((tax_period_months IS NULL AND tax_period_start_date IS NULL)
             OR (tax_period_months IN (1, 2, 3, 4, 6, 12)
                 AND tax_period_start_date IS NOT NULL))
  `);

  await knex('tax_settings').withSchema(APP_SCHEMA).insert({ id: 1 });

  /* ------------------------------ groups -------------------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('tax_groups', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.string('code', 40).notNullable().unique();
      table.string('name', 120).notNullable();
      table.string('description', 300).nullable();
      table.string('tax_treatment', 20).notNullable();
      table.boolean('is_active').notNullable().defaultTo(true);
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.uuid('updated_by').nullable();
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.tax_groups
    ADD CONSTRAINT chk_tax_groups_treatment
      CHECK (tax_treatment IN ('standard', 'zero_rated', 'exempt')),
    ADD CONSTRAINT chk_tax_groups_code CHECK (code ~ '^[A-Z0-9_]+$')
  `);

  /* ------------------------------ head office rates --------------- */
  await knex.schema.withSchema(APP_SCHEMA).createTable('tax_rates', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table
      .uuid('tax_group_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.tax_groups`)
      .onDelete('RESTRICT');
    table.string('country_code', 2).notNullable();
    table.decimal('rate_value', 7, 4).notNullable();
    table.date('effective_from').notNullable();
    table.date('effective_to').nullable();
    table.uuid('created_by').nullable();
    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    table.uuid('cancelled_by').nullable();
    table.timestamp('cancelled_at', { useTz: true }).nullable();
    table.index(
      ['tax_group_id', 'country_code', 'effective_from'],
      'idx_tax_rates_group_country',
    );
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.tax_rates
    ADD CONSTRAINT chk_tax_rates_value CHECK (rate_value >= 0 AND rate_value <= 100),
    ADD CONSTRAINT chk_tax_rates_period
      CHECK (effective_to IS NULL OR effective_to >= effective_from),
    ADD CONSTRAINT chk_tax_rates_country CHECK (country_code ~ '^[A-Z]{2}$')
  `);

  /* ------------------------------ branch overrides ---------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('tax_branch_rates', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');
      table
        .uuid('tax_group_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.tax_groups`)
        .onDelete('RESTRICT');
      table.decimal('rate_value', 7, 4).notNullable();
      table.date('effective_from').notNullable();
      table.date('effective_to').nullable();
      table.string('reason', 300).notNullable();
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.uuid('ended_by').nullable();
      table.timestamp('ended_at', { useTz: true }).nullable();
      table.uuid('cancelled_by').nullable();
      table.timestamp('cancelled_at', { useTz: true }).nullable();
      table.index(
        ['branch_id', 'tax_group_id', 'effective_from'],
        'idx_tax_branch_rates_branch_group',
      );
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.tax_branch_rates
    ADD CONSTRAINT chk_tax_branch_rates_value CHECK (rate_value >= 0 AND rate_value <= 100),
    ADD CONSTRAINT chk_tax_branch_rates_period
      CHECK (effective_to IS NULL OR effective_to >= effective_from)
  `);

  /* ------------------------------ branch registration ------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('tax_branch_config', (table) => {
      table
        .uuid('branch_id')
        .primary()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');
      table.string('tax_registration_number', 50).nullable();
      table.string('commercial_registration_number', 50).nullable();
      table.string('einvoice_system', 30).nullable();
      table.uuid('updated_by').nullable();
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  /* ------------------------------ channel tax --------------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('tax_channel_groups', (table) => {
      table.string('channel', 20).primary();
      table
        .uuid('tax_group_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.tax_groups`)
        .onDelete('RESTRICT');
      table.uuid('updated_by').nullable();
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.tax_channel_groups
    ADD CONSTRAINT chk_tax_channel_groups_channel CHECK (channel IN ${CHANNELS})
  `);

  /* ------------------------------ service charge exempt items ----- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('tax_service_charge_exempt_items', (table) => {
      table
        .uuid('item_id')
        .primary()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_items`)
        .onDelete('CASCADE');
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
    });

  /* ------------------------------ change log ---------------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('tax_config_audit', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.string('entity', 40).notNullable();
      table.string('entity_id', 100).nullable();
      table.uuid('branch_id').nullable();
      table.string('action', 30).notNullable();
      table.jsonb('old_values').nullable();
      table.jsonb('new_values').nullable();
      table.uuid('changed_by').nullable();
      table
        .timestamp('changed_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.index(['entity', 'changed_at'], 'idx_tax_config_audit_entity');
      table.index(['branch_id', 'changed_at'], 'idx_tax_config_audit_branch');
    });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('tax_config_audit')
    .dropTableIfExists('tax_service_charge_exempt_items')
    .dropTableIfExists('tax_channel_groups')
    .dropTableIfExists('tax_branch_config')
    .dropTableIfExists('tax_branch_rates')
    .dropTableIfExists('tax_rates')
    .dropTableIfExists('tax_groups')
    .dropTableIfExists('tax_settings');
}
