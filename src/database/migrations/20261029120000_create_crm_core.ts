import type { Knex } from 'knex';

const APP = 'app';

/*
 * CRM-1 (FR-CRM-001/002/003/004/005/010 foundation).
 *
 * - One customer file for the whole restaurant (not per branch). The phone
 *   is the lookup key, stored in E.164 and unique among non-anonymized rows.
 * - No tenant_id / RLS: every restaurant has its own database.
 * - orders.customer_id and the discount line "source" are created by the POS
 *   migration; this one only creates the CRM side and links the tax
 *   exemption's (so far empty) customer_id to it.
 * - crm_audit_events is the CRM trail (before/after) until a system audit
 *   log exists.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP).createTable('crm_customers', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table.string('phone', 20).notNullable();
    table.string('name', 150).notNullable();
    table.string('email', 150).nullable();
    table.date('dob').nullable();
    table.string('gender', 10).nullable();
    table.string('acquisition_source', 50).nullable();
    table.integer('lifetime_orders').notNullable().defaultTo(0);
    table.decimal('lifetime_spend', 18, 4).notNullable().defaultTo(0);
    table.timestamp('first_order_at', { useTz: true }).nullable();
    table.timestamp('last_order_at', { useTz: true }).nullable();
    table.string('segment_code', 30).notNullable().defaultTo('new');
    table.boolean('is_blacklisted').notNullable().defaultTo(false);
    table.text('blacklist_reason').nullable();
    table.timestamp('consent_recorded_at', { useTz: true }).nullable();
    table.string('consent_source', 30).nullable();
    table.string('consent_version', 20).nullable();
    table.timestamp('anonymized_at', { useTz: true }).nullable();
    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    table.timestamp('updated_at', { useTz: true }).nullable();
    table.uuid('created_by').nullable();
    table.uuid('updated_by').nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP}.crm_customers
      ADD CONSTRAINT ck_crm_customers_spend CHECK (lifetime_spend >= 0),
      ADD CONSTRAINT ck_crm_customers_orders CHECK (lifetime_orders >= 0),
      ADD CONSTRAINT ck_crm_customers_segment
        CHECK (segment_code IN ('new','regular','at_risk','churned')),
      ADD CONSTRAINT ck_crm_customers_blacklist
        CHECK (is_blacklisted = false OR blacklist_reason IS NOT NULL);
    CREATE UNIQUE INDEX ux_crm_customers_phone
      ON ${APP}.crm_customers (phone) WHERE anonymized_at IS NULL;
    CREATE INDEX ix_crm_customers_segment ON ${APP}.crm_customers (segment_code);
    CREATE INDEX ix_crm_customers_name ON ${APP}.crm_customers (lower(name));
  `);

  await knex.schema
    .withSchema(APP)
    .createTable('crm_customer_preferences', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('customer_id')
        .notNullable()
        .references('id')
        .inTable(`${APP}.crm_customers`);
      table.string('preference_type', 20).notNullable();
      table.string('value', 200).notNullable();
      table.string('severity', 20).nullable();
      table.text('notes').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.uuid('created_by').nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP}.crm_customer_preferences
      ADD CONSTRAINT ck_crm_pref_type
        CHECK (preference_type IN ('dietary','allergy','favorite_item')),
      ADD CONSTRAINT ck_crm_pref_severity
        CHECK (severity IS NULL OR severity IN ('mild','moderate','severe','life_threatening')),
      ADD CONSTRAINT ck_crm_allergy_severity
        CHECK (preference_type <> 'allergy' OR severity IS NOT NULL);
    CREATE UNIQUE INDEX ux_crm_pref_unique
      ON ${APP}.crm_customer_preferences (customer_id, preference_type, lower(value));
  `);

  await knex.schema.withSchema(APP).createTable('crm_vip_tiers', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table.string('tier_code', 30).notNullable().unique();
    table.string('name', 100).notNullable();
    table.decimal('min_spend_threshold', 18, 4).notNullable().defaultTo(0);
    table.integer('min_visit_count').notNullable().defaultTo(0);
    table.integer('evaluation_window_days').notNullable().defaultTo(365);
    table.integer('demotion_grace_days').notNullable().defaultTo(30);
    table.integer('priority').notNullable();
    table.boolean('is_active').notNullable().defaultTo(true);
    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    table.timestamp('updated_at', { useTz: true }).nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP}.crm_vip_tiers
      ADD CONSTRAINT ck_crm_vip_tiers_spend CHECK (min_spend_threshold >= 0),
      ADD CONSTRAINT ck_crm_vip_tiers_visits CHECK (min_visit_count >= 0),
      ADD CONSTRAINT ck_crm_vip_tiers_window CHECK (evaluation_window_days > 0),
      ADD CONSTRAINT ck_crm_vip_tiers_grace CHECK (demotion_grace_days >= 0);
    CREATE UNIQUE INDEX ux_crm_vip_tiers_priority
      ON ${APP}.crm_vip_tiers (priority) WHERE is_active;
  `);

  await knex.schema
    .withSchema(APP)
    .createTable('crm_customer_vip_status', (table) => {
      table
        .uuid('customer_id')
        .primary()
        .references('id')
        .inTable(`${APP}.crm_customers`);
      table
        .uuid('tier_id')
        .notNullable()
        .references('id')
        .inTable(`${APP}.crm_vip_tiers`);
      table
        .timestamp('effective_from', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('at_risk_since', { useTz: true }).nullable();
    });

  await knex.schema
    .withSchema(APP)
    .createTable('crm_vip_tier_history', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('customer_id')
        .notNullable()
        .references('id')
        .inTable(`${APP}.crm_customers`);
      table
        .uuid('from_tier_id')
        .nullable()
        .references('id')
        .inTable(`${APP}.crm_vip_tiers`);
      table
        .uuid('to_tier_id')
        .nullable()
        .references('id')
        .inTable(`${APP}.crm_vip_tiers`);
      table.string('trigger_type', 10).notNullable();
      table.text('reason').nullable();
      table.uuid('changed_by').nullable();
      table
        .timestamp('changed_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
    });

  await knex.raw(`
    ALTER TABLE ${APP}.crm_vip_tier_history
      ADD CONSTRAINT ck_crm_vip_history_trigger CHECK (trigger_type IN ('auto','manual'));
    CREATE INDEX ix_crm_vip_history_customer
      ON ${APP}.crm_vip_tier_history (customer_id, changed_at DESC);
  `);

  await knex.schema
    .withSchema(APP)
    .createTable('crm_vip_discount_policies', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('tier_id')
        .notNullable()
        .unique()
        .references('id')
        .inTable(`${APP}.crm_vip_tiers`);
      table.string('discount_type', 20).notNullable();
      table.decimal('discount_value', 18, 4).notNullable();
      table.decimal('max_discount_amount', 18, 4).nullable();
      table.string('scope', 30).notNullable().defaultTo('whole_order');
      table.boolean('stackable').notNullable().defaultTo(false);
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP}.crm_vip_discount_policies
      ADD CONSTRAINT ck_crm_vip_disc_type CHECK (discount_type IN ('percentage','amount')),
      ADD CONSTRAINT ck_crm_vip_disc_value CHECK (discount_value > 0),
      ADD CONSTRAINT ck_crm_vip_disc_pct
        CHECK (discount_type <> 'percentage' OR discount_value <= 100),
      ADD CONSTRAINT ck_crm_vip_disc_max
        CHECK (max_discount_amount IS NULL OR max_discount_amount > 0),
      ADD CONSTRAINT ck_crm_vip_disc_scope CHECK (scope IN ('whole_order','matched_categories'));
  `);

  await knex.schema
    .withSchema(APP)
    .createTable('crm_customer_visits', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('customer_id')
        .notNullable()
        .references('id')
        .inTable(`${APP}.crm_customers`);
      table
        .uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP}.branches`);
      table.uuid('order_id').nullable();
      table.string('channel', 20).notNullable();
      table.integer('party_size').nullable();
      table
        .timestamp('checked_in_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('checked_out_at', { useTz: true }).nullable();
      table.boolean('is_voided').notNullable().defaultTo(false);
      table.uuid('created_by').nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP}.crm_customer_visits
      ADD CONSTRAINT ck_crm_visit_channel
        CHECK (channel IN ('dine_in','takeaway','delivery','manual')),
      ADD CONSTRAINT ck_crm_visit_party CHECK (party_size IS NULL OR party_size > 0);
    CREATE INDEX ix_crm_visit_customer
      ON ${APP}.crm_customer_visits (customer_id, checked_in_at DESC);
    CREATE UNIQUE INDEX ux_crm_visit_order
      ON ${APP}.crm_customer_visits (order_id) WHERE order_id IS NOT NULL;
  `);

  await knex.schema.withSchema(APP).createTable('crm_audit_events', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table
      .uuid('customer_id')
      .nullable()
      .references('id')
      .inTable(`${APP}.crm_customers`);
    table.string('entity_type', 40).notNullable();
    table.uuid('entity_id').nullable();
    table.string('event_type', 60).notNullable();
    table.jsonb('before_value').nullable();
    table.jsonb('after_value').nullable();
    table.uuid('actor_user_id').nullable();
    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
  });

  await knex.raw(`
    CREATE INDEX ix_crm_audit_customer
      ON ${APP}.crm_audit_events (customer_id, created_at DESC);
  `);

  /*
   * The tax exemption request kept customer_id empty "until the CRM".
   */
  await knex.raw(`
    ALTER TABLE ${APP}.tax_invoice_exemptions
      ADD CONSTRAINT fk_tax_exemption_customer
      FOREIGN KEY (customer_id) REFERENCES ${APP}.crm_customers(id);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    `ALTER TABLE ${APP}.tax_invoice_exemptions DROP CONSTRAINT IF EXISTS fk_tax_exemption_customer`,
  );
  await knex.schema.withSchema(APP).dropTableIfExists('crm_audit_events');
  await knex.schema.withSchema(APP).dropTableIfExists('crm_customer_visits');
  await knex.schema
    .withSchema(APP)
    .dropTableIfExists('crm_vip_discount_policies');
  await knex.schema.withSchema(APP).dropTableIfExists('crm_vip_tier_history');
  await knex.schema
    .withSchema(APP)
    .dropTableIfExists('crm_customer_vip_status');
  await knex.schema.withSchema(APP).dropTableIfExists('crm_vip_tiers');
  await knex.schema
    .withSchema(APP)
    .dropTableIfExists('crm_customer_preferences');
  await knex.schema.withSchema(APP).dropTableIfExists('crm_customers');
}
