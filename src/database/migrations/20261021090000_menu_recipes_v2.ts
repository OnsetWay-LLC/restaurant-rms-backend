import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

const SALES_CHANNELS = [
  'dine_in',
  'takeaway',
  'delivery',
  'drive_thru',
  'kiosk',
  'qr_order',
];

/*
 * [table, has a description]
 */
const NAMED_TABLES: [string, boolean][] = [
  ['mnu_categories', false],
  ['mnu_items', true],
  ['mnu_modifier_groups', false],
  ['mnu_modifier_options', false],
  ['mnu_combos', true],
  ['mnu_combo_slots', false],
];

const NTF_CATEGORIES = [
  'approvals',
  'my_requests',
  'attendance',
  'payroll',
  'performance',
  'documents',
  'inventory',
  'transfers',
  'accounting',
  'security',
  'announcements',
];

const list = (values: string[]): string =>
  values.map((value) => `'${value}'`).join(', ');

/*
 * Menu & recipes after the frontend review (2026-10-20):
 * - menu names in the owner's two languages (names / descriptions jsonb;
 *   `name` stays = the first language, for search and sorting),
 * - prices in every currency used by the branches,
 * - category image, calories / allergens, default modifier option,
 * - sales channels per branch, branch schedules, 86 source,
 * - combos at item level (sku, barcodes, image, prices, tax, schedule),
 * - menu version (screens reload only on change),
 * - permissions flagged tenant_only,
 * - recipes: spec card instructions per language, production reverse,
 *   substitute rejection.
 */
export async function up(knex: Knex): Promise<void> {
  /* ---------------- permissions ---------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('sec_permissions', (t) => {
      t.boolean('tenant_only').notNullable().defaultTo(false);
    });

  /* ---------------- languages ---------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('restaurant_profile', (t) => {
      t.specificType('menu_languages', 'text[]')
        .notNullable()
        .defaultTo(knex.raw(`ARRAY['ar','en']::text[]`));
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.restaurant_profile
    ADD CONSTRAINT chk_restaurant_menu_languages
      CHECK (cardinality(menu_languages) BETWEEN 1 AND 2)
  `);

  for (const [table, hasDescription] of NAMED_TABLES) {
    await knex.schema.withSchema(APP_SCHEMA).alterTable(table, (t) => {
      t.jsonb('names').notNullable().defaultTo('{}');
      if (hasDescription) t.jsonb('descriptions').notNullable().defaultTo('{}');
    });

    await knex.raw(
      `UPDATE ${APP_SCHEMA}.${table} SET names = jsonb_build_object('ar', name)`,
    );

    if (hasDescription) {
      await knex.raw(`
        UPDATE ${APP_SCHEMA}.${table}
        SET descriptions = jsonb_build_object('ar', description)
        WHERE description IS NOT NULL
      `);
    }
  }

  /* ---------------- currencies ---------------- */
  for (const [table, key, parent] of [
    ['mnu_item_currency_prices', 'item_id', 'mnu_items'],
    ['mnu_combo_currency_prices', 'combo_id', 'mnu_combos'],
  ]) {
    await knex.schema.withSchema(APP_SCHEMA).createTable(table, (t) => {
      t.uuid(key)
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.${parent}`)
        .onDelete('CASCADE');
      t.string('currency_code', 3).notNullable();
      t.decimal('price', 18, 4).notNullable();
      t.uuid('updated_by').nullable();
      t.timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.primary([key, 'currency_code']);
    });

    await knex.raw(
      `ALTER TABLE ${APP_SCHEMA}.${table} ADD CONSTRAINT chk_${table}_price CHECK (price > 0)`,
    );
  }

  /* ---------------- categories / items ---------------- */
  await knex.schema.withSchema(APP_SCHEMA).alterTable('mnu_categories', (t) => {
    t.string('image_path', 300).nullable();
    t.string('image_mime', 50).nullable();
  });

  for (const table of ['mnu_items', 'mnu_combos']) {
    await knex.schema.withSchema(APP_SCHEMA).alterTable(table, (t) => {
      t.integer('calories').nullable();
      t.specificType('allergens', 'text[]')
        .notNullable()
        .defaultTo(knex.raw(`'{}'::text[]`));
    });
  }

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('mnu_modifier_options', (t) => {
      t.boolean('is_default').notNullable().defaultTo(false);
    });

  /* ---------------- branches ---------------- */
  await knex.schema.withSchema(APP_SCHEMA).alterTable('branches', (t) => {
    t.specificType('sales_channels', 'text[]')
      .notNullable()
      .defaultTo(knex.raw(`ARRAY[${list(SALES_CHANNELS)}]::text[]`));
  });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('mnu_item_availability', (t) => {
      t.uuid('branch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('CASCADE');
    });

  /* ---------------- 86 ---------------- */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('mnu_item_suspensions', (t) => {
      t.string('source', 10).notNullable().defaultTo('manual');
      t.jsonb('auto_missing').nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.mnu_item_suspensions
    ADD CONSTRAINT chk_mnu_item_suspensions_source CHECK (source IN ('manual', 'auto'))
  `);

  await knex.raw(`
    UPDATE ${APP_SCHEMA}.mnu_item_suspensions
    SET source = 'auto'
    WHERE reason LIKE 'AUTO 86%'
  `);

  /* ---------------- combos ---------------- */
  await knex.schema.withSchema(APP_SCHEMA).alterTable('mnu_combos', (t) => {
    t.string('sku', 60).nullable();
    t.string('image_path', 300).nullable();
    t.string('image_mime', 50).nullable();
  });

  await knex.raw(`
    CREATE UNIQUE INDEX uq_mnu_combos_sku ON ${APP_SCHEMA}.mnu_combos (lower(sku)) WHERE sku IS NOT NULL
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_combo_barcodes', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('combo_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_combos`)
        .onDelete('CASCADE');
      t.string('barcode', 60).notNullable().unique();
      t.string('barcode_type', 20).notNullable().defaultTo('ean13');
      t.boolean('is_primary').notNullable().defaultTo(false);
      t.uuid('created_by').nullable();
      t.timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.index(['combo_id'], 'idx_mnu_combo_barcodes_combo');
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_combo_channel_prices', (t) => {
      t.uuid('combo_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_combos`)
        .onDelete('CASCADE');
      t.string('channel', 20).notNullable();
      t.decimal('price', 18, 4).notNullable();
      t.uuid('updated_by').nullable();
      t.timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.primary(['combo_id', 'channel']);
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_combo_branch_prices', (t) => {
      t.uuid('combo_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_combos`)
        .onDelete('CASCADE');
      t.uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('CASCADE');
      t.string('channel', 20).notNullable();
      t.decimal('price', 18, 4).notNullable();
      t.uuid('updated_by').nullable();
      t.timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.primary(['combo_id', 'branch_id', 'channel']);
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_combo_tax_groups', (t) => {
      t.uuid('combo_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_combos`)
        .onDelete('CASCADE');
      t.string('channel', 20).notNullable();
      t.string('tax_group_code', 40).notNullable();
      t.uuid('updated_by').nullable();
      t.timestamp('updated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      t.primary(['combo_id', 'channel']);
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('mnu_combo_availability', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('combo_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.mnu_combos`)
        .onDelete('CASCADE');
      t.uuid('branch_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('CASCADE');
      t.smallint('day_of_week').notNullable();
      t.time('start_time').notNullable();
      t.time('end_time').notNullable();
      t.boolean('crosses_midnight').notNullable().defaultTo(false);
      t.index(['combo_id'], 'idx_mnu_combo_availability_combo');
    });

  for (const table of [
    'mnu_combo_channel_prices',
    'mnu_combo_branch_prices',
    'mnu_combo_tax_groups',
  ]) {
    await knex.raw(
      `ALTER TABLE ${APP_SCHEMA}.${table} ADD CONSTRAINT chk_${table}_channel CHECK (channel IN (${list(SALES_CHANNELS)}))`,
    );
  }

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.mnu_combo_availability
    ADD CONSTRAINT chk_mnu_combo_availability_dow CHECK (day_of_week BETWEEN 0 AND 6)
  `);

  /* ---------------- menu version ---------------- */
  await knex.schema.withSchema(APP_SCHEMA).createTable('mnu_state', (t) => {
    t.smallint('id').primary().defaultTo(1);
    t.bigInteger('version').notNullable().defaultTo(1);
    t.timestamp('changed_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
  });

  await knex.raw(
    `ALTER TABLE ${APP_SCHEMA}.mnu_state ADD CONSTRAINT chk_mnu_state_single CHECK (id = 1)`,
  );
  await knex(`${APP_SCHEMA}.mnu_state`).insert({ id: 1 });

  /* ---------------- notifications: 'menu' category ---------------- */
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.ntf_notifications
    DROP CONSTRAINT chk_ntf_notifications_category,
    ADD CONSTRAINT chk_ntf_notifications_category
      CHECK (category IN (${list([...NTF_CATEGORIES, 'menu'])}))
  `);

  /* ---------------- recipes ---------------- */
  await knex.schema.withSchema(APP_SCHEMA).alterTable('rcp_spec_cards', (t) => {
    t.jsonb('plating_instructions').notNullable().defaultTo('{}');
  });

  await knex.raw(`
    UPDATE ${APP_SCHEMA}.rcp_spec_cards
    SET plating_instructions = jsonb_strip_nulls(
      jsonb_build_object('ar', plating_instructions_ar, 'en', plating_instructions_en)
    )
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('rcp_production_batches', (t) => {
      t.timestamp('reversed_at', { useTz: true }).nullable();
      t.uuid('reversed_by').nullable();
      t.string('reverse_reason', 500).nullable();
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('rcp_recipe_substitutes', (t) => {
      t.uuid('rejected_by').nullable();
      t.timestamp('rejected_at', { useTz: true }).nullable();
      t.string('rejection_reason', 500).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_recipe_substitutes
    DROP CONSTRAINT chk_rcp_substitutes_status,
    ADD CONSTRAINT chk_rcp_substitutes_status
      CHECK (status IN ('approved', 'pending_approval', 'rejected'))
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    `DELETE FROM ${APP_SCHEMA}.rcp_recipe_substitutes WHERE status = 'rejected'`,
  );
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.rcp_recipe_substitutes
    DROP CONSTRAINT chk_rcp_substitutes_status,
    ADD CONSTRAINT chk_rcp_substitutes_status
      CHECK (status IN ('approved', 'pending_approval'))
  `);
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('rcp_recipe_substitutes', (t) => {
      t.dropColumns('rejected_by', 'rejected_at', 'rejection_reason');
    });
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('rcp_production_batches', (t) => {
      t.dropColumns('reversed_at', 'reversed_by', 'reverse_reason');
    });
  await knex.schema.withSchema(APP_SCHEMA).alterTable('rcp_spec_cards', (t) => {
    t.dropColumn('plating_instructions');
  });

  await knex.raw(
    `DELETE FROM ${APP_SCHEMA}.ntf_notifications WHERE category = 'menu'`,
  );
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.ntf_notifications
    DROP CONSTRAINT chk_ntf_notifications_category,
    ADD CONSTRAINT chk_ntf_notifications_category
      CHECK (category IN (${list(NTF_CATEGORIES)}))
  `);

  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('mnu_state');
  for (const table of [
    'mnu_combo_availability',
    'mnu_combo_tax_groups',
    'mnu_combo_branch_prices',
    'mnu_combo_channel_prices',
    'mnu_combo_barcodes',
    'mnu_combo_currency_prices',
    'mnu_item_currency_prices',
  ]) {
    await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(table);
  }
  await knex.raw(`DROP INDEX IF EXISTS ${APP_SCHEMA}.uq_mnu_combos_sku`);
  await knex.schema.withSchema(APP_SCHEMA).alterTable('mnu_combos', (t) => {
    t.dropColumns('sku', 'image_path', 'image_mime');
  });

  await knex.raw(
    `ALTER TABLE ${APP_SCHEMA}.mnu_item_suspensions DROP CONSTRAINT chk_mnu_item_suspensions_source`,
  );
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('mnu_item_suspensions', (t) => {
      t.dropColumns('source', 'auto_missing');
    });
  await knex.raw(
    `DELETE FROM ${APP_SCHEMA}.mnu_item_availability WHERE branch_id IS NOT NULL`,
  );
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('mnu_item_availability', (t) => {
      t.dropColumn('branch_id');
    });
  await knex.schema.withSchema(APP_SCHEMA).alterTable('branches', (t) => {
    t.dropColumn('sales_channels');
  });
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('mnu_modifier_options', (t) => {
      t.dropColumn('is_default');
    });
  for (const table of ['mnu_items', 'mnu_combos']) {
    await knex.schema.withSchema(APP_SCHEMA).alterTable(table, (t) => {
      t.dropColumns('calories', 'allergens');
    });
  }
  await knex.schema.withSchema(APP_SCHEMA).alterTable('mnu_categories', (t) => {
    t.dropColumns('image_path', 'image_mime');
  });
  for (const [table, hasDescription] of NAMED_TABLES) {
    await knex.schema.withSchema(APP_SCHEMA).alterTable(table, (t) => {
      t.dropColumn('names');
      if (hasDescription) t.dropColumn('descriptions');
    });
  }
  await knex.raw(
    `ALTER TABLE ${APP_SCHEMA}.restaurant_profile DROP CONSTRAINT chk_restaurant_menu_languages`,
  );
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('restaurant_profile', (t) => {
      t.dropColumn('menu_languages');
    });
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('sec_permissions', (t) => {
      t.dropColumn('tenant_only');
    });
}
