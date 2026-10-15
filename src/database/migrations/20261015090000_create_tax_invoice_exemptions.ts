import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * TAX part T-3 — invoice-level exemption (FR-TAX-005, decision
 * 2026-10-13 part 2): an embassy / charity brings a certificate, the
 * whole invoice is exempt from sales tax.
 * - tax_exemption_reasons: the owner's list (certificate / attachment
 *   required per reason).
 * - tax_branch_config.exemption_approval_threshold: up to this exempted
 *   tax the exemption is approved at once; above it (or when empty)
 *   someone with tax.exemption.approve must approve.
 * - tax_invoice_exemptions: one per invoice, used once by the engine.
 *   customer_id stays empty until the CRM (part 3).
 * - tax_calculation_log: the exemption and the exempted tax of each
 *   calculation.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('tax_branch_config', (table) => {
      table.decimal('exemption_approval_threshold', 18, 4).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.tax_branch_config
    ADD CONSTRAINT chk_tax_branch_config_exemption_threshold
      CHECK (exemption_approval_threshold IS NULL OR exemption_approval_threshold >= 0)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('tax_exemption_reasons', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.string('code', 40).notNullable().unique();
      table.string('name', 150).notNullable();
      table.boolean('requires_certificate').notNullable().defaultTo(true);
      table.boolean('requires_attachment').notNullable().defaultTo(false);
      table.boolean('is_active').notNullable().defaultTo(true);
      table.integer('sort_order').notNullable().defaultTo(0);
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.uuid('updated_by').nullable();
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('tax_invoice_exemptions', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');
      table
        .uuid('reason_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.tax_exemption_reasons`)
        .onDelete('RESTRICT');
      table.string('entity_name', 200).notNullable();
      table.string('certificate_no', 100).nullable();
      table.string('notes', 500).nullable();
      /*
       * The tax that will be exempted (from the preview); the invoice
       * may not exempt more.
       */
      table.decimal('tax_amount', 18, 4).notNullable();
      table.string('currency_code', 3).notNullable();
      table.string('status', 20).notNullable().defaultTo('pending_approval');
      table.string('approval_mode', 20).nullable();
      table.text('file_path').nullable();
      table.string('file_name', 255).nullable();
      table.string('file_mime', 100).nullable();
      table.integer('file_size').nullable();
      table.uuid('customer_id').nullable();
      table.uuid('requested_by').nullable();
      table
        .timestamp('requested_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.uuid('decided_by').nullable();
      table.timestamp('decided_at', { useTz: true }).nullable();
      table.string('rejection_reason', 500).nullable();
      table.timestamp('used_at', { useTz: true }).nullable();
      table.string('used_document_type', 40).nullable();
      table.string('used_document_id', 100).nullable();
      table.uuid('calculation_log_id').nullable();
      table.uuid('cancelled_by').nullable();
      table.timestamp('cancelled_at', { useTz: true }).nullable();
      table.index(['branch_id', 'status'], 'idx_tax_invoice_exemptions_branch');
      table.index(['requested_at'], 'idx_tax_invoice_exemptions_requested');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.tax_invoice_exemptions
    ADD CONSTRAINT chk_tax_invoice_exemptions_status
      CHECK (status IN ('pending_approval', 'approved', 'rejected', 'used', 'cancelled')),
    ADD CONSTRAINT chk_tax_invoice_exemptions_mode
      CHECK (approval_mode IS NULL OR approval_mode IN ('threshold', 'self', 'manual')),
    ADD CONSTRAINT chk_tax_invoice_exemptions_amount CHECK (tax_amount > 0)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('tax_calculation_log', (table) => {
      table.uuid('exemption_id').nullable();
      table.decimal('exempted_amount', 18, 4).notNullable().defaultTo(0);
    });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('tax_calculation_log', (table) => {
      table.dropColumn('exempted_amount');
      table.dropColumn('exemption_id');
    });
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('tax_invoice_exemptions');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('tax_exemption_reasons');
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.tax_branch_config
    DROP CONSTRAINT IF EXISTS chk_tax_branch_config_exemption_threshold
  `);
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('tax_branch_config', (table) => {
      table.dropColumn('exemption_approval_threshold');
    });
}
