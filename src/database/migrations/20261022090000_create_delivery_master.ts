import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * DLV — delivery master data, before the POS (decisions 2026-10-21):
 * - FR-DLV-003 drivers (optional link to an employee), their branches
 *   and shifts;
 * - FR-DLV-001 delivery zones per branch: polygon, radius from the
 *   branch, or named areas; fixed or tiered fee, minimum order, ETA;
 *   branches get coordinates;
 * - FR-DLV-009 delivery companies, linked branches, dated contract
 *   terms, encrypted credentials;
 * - FR-DLV-010 / 011 commission rules and fee-bearing policies;
 * - FR-DLV-012 platform price lists (versions);
 * - FR-DLV-015 platform catalog and menu mappings.
 * Orders, dispatch, cash, webhooks and reconciliation come with the POS.
 */
const list = (values: string[]): string =>
  values.map((value) => `'${value}'`).join(', ');

async function check(
  knex: Knex,
  table: string,
  name: string,
  rule: string,
): Promise<void> {
  await knex.raw(
    `ALTER TABLE ${APP_SCHEMA}.${table} ADD CONSTRAINT ${name} CHECK (${rule})`,
  );
}

function audit(t: Knex.CreateTableBuilder, knex: Knex): void {
  t.uuid('created_by').nullable();
  t.uuid('updated_by').nullable();
  t.timestamp('created_at', { useTz: true })
    .notNullable()
    .defaultTo(knex.fn.now());
  t.timestamp('updated_at', { useTz: true }).nullable();
}

export async function up(knex: Knex): Promise<void> {
  /* ---------------- branches: coordinates ---------------- */
  await knex.schema.withSchema(APP_SCHEMA).alterTable('branches', (t) => {
    t.decimal('latitude', 9, 6).nullable();
    t.decimal('longitude', 9, 6).nullable();
  });
  await check(
    knex,
    'branches',
    'chk_branches_coordinates',
    `(latitude IS NULL AND longitude IS NULL) OR
     (latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180)`,
  );

  /* ---------------- drivers ---------------- */
  await knex.schema.withSchema(APP_SCHEMA).createTable('dlv_drivers', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('employee_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.hr_employees`);
    t.string('name', 150).notNullable();
    t.string('phone', 30).notNullable();
    t.string('vehicle_type', 20).notNullable().defaultTo('motorcycle');
    t.string('vehicle_plate', 30).nullable();
    t.string('license_no', 50).nullable();
    t.date('license_expiry').nullable();
    t.smallint('max_concurrent_orders').notNullable().defaultTo(3);
    t.string('availability_status', 20).notNullable().defaultTo('off_shift');
    t.string('status_reason', 300).nullable();
    t.timestamp('status_changed_at', { useTz: true }).nullable();
    t.text('notes').nullable();
    t.boolean('is_active').notNullable().defaultTo(true);
    t.timestamp('archived_at', { useTz: true }).nullable();
    audit(t, knex);
  });
  await check(
    knex,
    'dlv_drivers',
    'chk_dlv_drivers_vehicle',
    `vehicle_type IN (${list(['motorcycle', 'car', 'bicycle', 'on_foot'])})`,
  );
  await check(
    knex,
    'dlv_drivers',
    'chk_dlv_drivers_status',
    `availability_status IN (${list(['off_shift', 'available', 'on_delivery', 'on_break', 'suspended'])})`,
  );
  await check(
    knex,
    'dlv_drivers',
    'chk_dlv_drivers_capacity',
    'max_concurrent_orders BETWEEN 1 AND 20',
  );
  await knex.raw(`
    CREATE UNIQUE INDEX uq_dlv_drivers_phone
      ON ${APP_SCHEMA}.dlv_drivers (phone) WHERE archived_at IS NULL
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX uq_dlv_drivers_employee
      ON ${APP_SCHEMA}.dlv_drivers (employee_id)
      WHERE archived_at IS NULL AND employee_id IS NOT NULL
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('dlv_driver_branches', (t) => {
      t.uuid('driver_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.dlv_drivers`)
        .onDelete('CASCADE');
      t.uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`);
      t.primary(['driver_id', 'branch_id']);
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('dlv_driver_shifts', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('driver_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.dlv_drivers`);
      t.uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`);
      t.string('status', 10).notNullable().defaultTo('open');
      t.timestamp('started_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.uuid('started_by').nullable();
      t.timestamp('ended_at', { useTz: true }).nullable();
      t.uuid('ended_by').nullable();
      t.string('notes', 300).nullable();
      t.index(['driver_id', 'started_at'], 'idx_dlv_driver_shifts_driver');
    });
  await check(
    knex,
    'dlv_driver_shifts',
    'chk_dlv_driver_shifts_status',
    `status IN ('open', 'closed')`,
  );
  await knex.raw(`
    CREATE UNIQUE INDEX uq_dlv_driver_shifts_open
      ON ${APP_SCHEMA}.dlv_driver_shifts (driver_id) WHERE status = 'open'
  `);

  /* ---------------- zones ---------------- */
  await knex.schema.withSchema(APP_SCHEMA).createTable('dlv_zones', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('branch_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.branches`);
    t.string('name', 150).notNullable();
    t.string('zone_type', 20).notNullable();
    /* polygon: GeoJSON Polygon { type, coordinates: [[[lng, lat], ...]] } */
    t.jsonb('boundary').nullable();
    t.integer('radius_m').nullable();
    /* named_area: the area names (normalised copy for matching) */
    t.specificType('areas', 'text[]').notNullable().defaultTo('{}');
    t.specificType('areas_normalized', 'text[]').notNullable().defaultTo('{}');
    t.string('fee_mode', 10).notNullable().defaultTo('fixed');
    t.decimal('base_fee', 18, 4).notNullable().defaultTo(0);
    /* tiered: [{ "up_to": 15, "fee": 3 }, { "up_to": null, "fee": 0 }] */
    t.jsonb('fee_tiers').notNullable().defaultTo('[]');
    t.decimal('min_order_amount', 18, 4).notNullable().defaultTo(0);
    t.integer('eta_minutes').nullable();
    t.integer('priority').notNullable().defaultTo(0);
    t.boolean('is_active').notNullable().defaultTo(true);
    t.timestamp('archived_at', { useTz: true }).nullable();
    audit(t, knex);
    t.index(['branch_id'], 'idx_dlv_zones_branch');
  });
  await check(
    knex,
    'dlv_zones',
    'chk_dlv_zones_type',
    `zone_type IN ('polygon', 'radius', 'named_area')`,
  );
  await check(
    knex,
    'dlv_zones',
    'chk_dlv_zones_fee_mode',
    `fee_mode IN ('fixed', 'tiered')`,
  );
  await check(
    knex,
    'dlv_zones',
    'chk_dlv_zones_amounts',
    'base_fee >= 0 AND min_order_amount >= 0 AND (eta_minutes IS NULL OR eta_minutes > 0) AND (radius_m IS NULL OR radius_m > 0)',
  );

  /* ---------------- delivery companies ---------------- */
  await knex.schema.withSchema(APP_SCHEMA).createTable('dlv_providers', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('code', 40).notNullable();
    t.string('name', 150).notNullable();
    t.string('provider_type', 20).notNullable();
    t.string('integration_mode', 20).notNullable().defaultTo('manual');
    t.string('tax_number', 50).nullable();
    t.jsonb('contact').notNullable().defaultTo('{}');
    t.text('api_key_encrypted').nullable();
    t.string('api_key_last4', 4).nullable();
    t.text('webhook_secret_encrypted').nullable();
    t.string('webhook_secret_last4', 4).nullable();
    t.timestamp('credentials_rotated_at', { useTz: true }).nullable();
    t.uuid('credentials_rotated_by').nullable();
    t.uuid('receivable_account_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.acc_accounts`);
    t.uuid('commission_expense_account_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.acc_accounts`);
    t.text('notes').nullable();
    t.boolean('is_active').notNullable().defaultTo(true);
    t.timestamp('archived_at', { useTz: true }).nullable();
    audit(t, knex);
  });
  await check(
    knex,
    'dlv_providers',
    'chk_dlv_providers_type',
    `provider_type IN ('marketplace', 'fleet', 'hybrid')`,
  );
  await check(
    knex,
    'dlv_providers',
    'chk_dlv_providers_integration',
    `integration_mode IN ('webhook', 'polling', 'manual')`,
  );
  await knex.raw(`
    CREATE UNIQUE INDEX uq_dlv_providers_code
      ON ${APP_SCHEMA}.dlv_providers (lower(code))
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('dlv_provider_branches', (t) => {
      t.uuid('provider_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.dlv_providers`)
        .onDelete('CASCADE');
      t.uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`);
      /* the branch (store) id on the platform */
      t.string('external_store_id', 100).nullable();
      t.boolean('is_active').notNullable().defaultTo(true);
      t.timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.primary(['provider_id', 'branch_id']);
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('dlv_provider_terms', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('provider_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.dlv_providers`)
        .onDelete('CASCADE');
      t.string('settlement_cycle', 20).notNullable();
      t.integer('settlement_grace_days').notNullable().defaultTo(0);
      t.string('collection_mode', 30).notNullable();
      t.string('commission_tax_treatment', 20).notNullable();
      t.decimal('commission_tax_rate', 7, 4).notNullable().defaultTo(0);
      /* FR-DLV-012 — allowed difference between platform and list price */
      t.decimal('price_tolerance', 18, 4).notNullable().defaultTo(0.01);
      t.date('effective_from').notNullable();
      t.date('effective_to').nullable();
      t.string('notes', 300).nullable();
      t.uuid('created_by').nullable();
      t.timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.index(['provider_id', 'effective_from'], 'idx_dlv_provider_terms');
    });
  await check(
    knex,
    'dlv_provider_terms',
    'chk_dlv_provider_terms_values',
    `settlement_cycle IN ('weekly', 'biweekly', 'monthly')
     AND collection_mode IN ('provider_collects', 'restaurant_collects')
     AND commission_tax_treatment IN ('taxable', 'exempt')
     AND settlement_grace_days BETWEEN 0 AND 365
     AND commission_tax_rate BETWEEN 0 AND 100
     AND price_tolerance >= 0
     AND (effective_to IS NULL OR effective_to >= effective_from)`,
  );

  /* ---------------- commission rules ---------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('dlv_commission_rules', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('provider_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.dlv_providers`)
        .onDelete('CASCADE');
      t.string('name', 150).nullable();
      t.string('scope_type', 20).notNullable();
      /* branch / category / menu item id */
      t.uuid('scope_id').nullable();
      /* order_type value */
      t.string('scope_value', 30).nullable();
      t.string('calc_type', 20).notNullable();
      t.decimal('rate_percent', 7, 4).nullable();
      t.decimal('fixed_amount', 18, 4).nullable();
      /* tiered: [{ "up_to": 10, "type": "fixed", "value": 1.5 }, ...] */
      t.jsonb('tiers').notNullable().defaultTo('[]');
      t.string('commission_base', 30).notNullable();
      t.decimal('cap_amount', 18, 4).nullable();
      t.integer('priority').notNullable().defaultTo(0);
      t.date('effective_from').notNullable();
      t.date('effective_to').nullable();
      t.boolean('is_active').notNullable().defaultTo(true);
      t.string('notes', 300).nullable();
      audit(t, knex);
      t.index(['provider_id'], 'idx_dlv_commission_rules_provider');
    });
  await check(
    knex,
    'dlv_commission_rules',
    'chk_dlv_commission_rules_values',
    `scope_type IN ('provider', 'branch', 'category', 'menu_item', 'order_type')
     AND calc_type IN ('percentage', 'fixed_amount', 'tiered', 'hybrid')
     AND commission_base IN ('net_before_tax', 'gross_after_tax', 'including_delivery_fee', 'after_promotions')
     AND (rate_percent IS NULL OR rate_percent BETWEEN 0 AND 100)
     AND (fixed_amount IS NULL OR fixed_amount >= 0)
     AND (cap_amount IS NULL OR cap_amount >= 0)
     AND (effective_to IS NULL OR effective_to >= effective_from)`,
  );

  /* ---------------- fee-bearing policies ---------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('dlv_fee_policies', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('provider_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.dlv_providers`)
        .onDelete('CASCADE');
      t.string('fee_type', 30).notNullable();
      t.string('bearer', 20).notNullable();
      t.decimal('restaurant_share_percent', 7, 4).nullable();
      /* a campaign with its own share (the promotions module comes later) */
      t.string('campaign_code', 60).nullable();
      t.string('campaign_name', 150).nullable();
      t.date('effective_from').notNullable();
      t.date('effective_to').nullable();
      t.boolean('is_active').notNullable().defaultTo(true);
      audit(t, knex);
      t.index(['provider_id'], 'idx_dlv_fee_policies_provider');
    });
  await check(
    knex,
    'dlv_fee_policies',
    'chk_dlv_fee_policies_values',
    `fee_type IN ('delivery_fee', 'promo_discount', 'service_fee', 'packaging_fee', 'small_order_fee', 'driver_tip')
     AND bearer IN ('restaurant', 'provider', 'customer', 'shared')
     AND (bearer <> 'shared' OR restaurant_share_percent IS NOT NULL)
     AND (restaurant_share_percent IS NULL OR restaurant_share_percent BETWEEN 0 AND 100)
     AND (effective_to IS NULL OR effective_to >= effective_from)`,
  );

  /* ---------------- platform price lists ---------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('dlv_price_lists', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('provider_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.dlv_providers`)
        .onDelete('CASCADE');
      t.uuid('branch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`);
      t.string('name', 150).notNullable();
      t.string('markup_mode', 10).notNullable().defaultTo('percent');
      t.decimal('markup_percent', 9, 4).notNullable().defaultTo(0);
      t.decimal('markup_amount', 18, 4).notNullable().defaultTo(0);
      t.decimal('rounding_step', 18, 4).nullable();
      t.string('currency_code', 3).notNullable();
      t.string('status', 10).notNullable().defaultTo('draft');
      t.integer('version_no').notNullable().defaultTo(1);
      t.date('effective_from').notNullable();
      t.timestamp('generated_at', { useTz: true }).nullable();
      t.timestamp('published_at', { useTz: true }).nullable();
      t.uuid('published_by').nullable();
      t.timestamp('archived_at', { useTz: true }).nullable();
      audit(t, knex);
      t.index(['provider_id', 'branch_id'], 'idx_dlv_price_lists_provider');
    });
  await check(
    knex,
    'dlv_price_lists',
    'chk_dlv_price_lists_values',
    `markup_mode IN ('percent', 'amount', 'none')
     AND status IN ('draft', 'published', 'archived')
     AND markup_percent >= -100
     AND (rounding_step IS NULL OR rounding_step > 0)`,
  );
  /* one published and one draft per provider × branch */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_dlv_price_lists_published
      ON ${APP_SCHEMA}.dlv_price_lists
      (provider_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid))
      WHERE status = 'published'
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX uq_dlv_price_lists_draft
      ON ${APP_SCHEMA}.dlv_price_lists
      (provider_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid))
      WHERE status = 'draft'
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('dlv_price_list_items', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('price_list_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.dlv_price_lists`)
        .onDelete('CASCADE');
      t.uuid('menu_item_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_items`);
      t.uuid('modifier_option_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_modifier_options`);
      t.uuid('combo_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_combos`);
      t.decimal('base_price', 18, 4).notNullable();
      t.decimal('price', 18, 4).notNullable();
      t.boolean('is_override').notNullable().defaultTo(false);
      t.uuid('updated_by').nullable();
      t.timestamp('updated_at', { useTz: true }).nullable();
    });
  await check(
    knex,
    'dlv_price_list_items',
    'chk_dlv_price_list_items_target',
    `num_nonnulls(menu_item_id, modifier_option_id, combo_id) = 1 AND price >= 0`,
  );
  await knex.raw(`
    CREATE UNIQUE INDEX uq_dlv_price_list_items_item
      ON ${APP_SCHEMA}.dlv_price_list_items (price_list_id, menu_item_id)
      WHERE menu_item_id IS NOT NULL
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX uq_dlv_price_list_items_option
      ON ${APP_SCHEMA}.dlv_price_list_items (price_list_id, modifier_option_id)
      WHERE modifier_option_id IS NOT NULL
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX uq_dlv_price_list_items_combo
      ON ${APP_SCHEMA}.dlv_price_list_items (price_list_id, combo_id)
      WHERE combo_id IS NOT NULL
  `);

  /* ---------------- platform catalog and mappings ---------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('dlv_provider_catalog', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('provider_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.dlv_providers`)
        .onDelete('CASCADE');
      t.uuid('branch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`);
      t.string('kind', 10).notNullable().defaultTo('item');
      t.string('code', 100).notNullable();
      t.string('name', 200).notNullable();
      t.decimal('price', 18, 4).nullable();
      t.timestamp('imported_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.uuid('imported_by').nullable();
    });
  await check(
    knex,
    'dlv_provider_catalog',
    'chk_dlv_provider_catalog_kind',
    `kind IN ('item', 'modifier')`,
  );
  await knex.raw(`
    CREATE UNIQUE INDEX uq_dlv_provider_catalog
      ON ${APP_SCHEMA}.dlv_provider_catalog
      (provider_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), kind, code)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('dlv_menu_mappings', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('provider_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.dlv_providers`)
        .onDelete('CASCADE');
      t.uuid('branch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`);
      t.string('kind', 10).notNullable().defaultTo('item');
      t.string('provider_code', 100).notNullable();
      t.string('provider_name', 200).nullable();
      /* modifier mappings */
      t.uuid('modifier_option_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_modifier_options`);
      t.string('mapping_type', 20).notNullable().defaultTo('one_to_one');
      t.string('match_source', 30).notNullable().defaultTo('manual');
      t.decimal('similarity_score', 5, 4).nullable();
      t.string('status', 10).notNullable().defaultTo('active');
      t.timestamp('voided_at', { useTz: true }).nullable();
      t.uuid('voided_by').nullable();
      audit(t, knex);
    });
  await check(
    knex,
    'dlv_menu_mappings',
    'chk_dlv_menu_mappings_values',
    `kind IN ('item', 'modifier')
     AND mapping_type IN ('one_to_one', 'composite')
     AND match_source IN ('manual', 'suggested_confirmed')
     AND status IN ('active', 'void')
     AND (kind = 'item' OR modifier_option_id IS NOT NULL)`,
  );
  await knex.raw(`
    CREATE UNIQUE INDEX uq_dlv_menu_mappings_active
      ON ${APP_SCHEMA}.dlv_menu_mappings
      (provider_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), kind, provider_code)
      WHERE status = 'active'
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('dlv_menu_mapping_items', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('mapping_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.dlv_menu_mappings`)
        .onDelete('CASCADE');
      t.uuid('menu_item_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_items`);
      t.uuid('combo_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_combos`);
      t.decimal('quantity', 18, 4).notNullable().defaultTo(1);
      t.integer('sort_order').notNullable().defaultTo(0);
    });
  await check(
    knex,
    'dlv_menu_mapping_items',
    'chk_dlv_menu_mapping_items_qty',
    '(menu_item_id IS NULL) <> (combo_id IS NULL) AND quantity > 0',
  );
}

export async function down(knex: Knex): Promise<void> {
  for (const table of [
    'dlv_menu_mapping_items',
    'dlv_menu_mappings',
    'dlv_provider_catalog',
    'dlv_price_list_items',
    'dlv_price_lists',
    'dlv_fee_policies',
    'dlv_commission_rules',
    'dlv_provider_terms',
    'dlv_provider_branches',
    'dlv_providers',
    'dlv_zones',
    'dlv_driver_shifts',
    'dlv_driver_branches',
    'dlv_drivers',
  ]) {
    await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(table);
  }

  await knex.raw(
    `ALTER TABLE ${APP_SCHEMA}.branches DROP CONSTRAINT IF EXISTS chk_branches_coordinates`,
  );
  await knex.schema.withSchema(APP_SCHEMA).alterTable('branches', (t) => {
    t.dropColumns('latitude', 'longitude');
  });
}
