import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * FR-PUR-001 (minimal) — supplier master, needed now for the per-supplier
 * payable account (team lead decision 2026-10-01: every supplier gets its
 * own AP account, created automatically).
 *
 * Project adaptations: plural table, single `name`, no tenant_id,
 * tax_registration_no optional (small local suppliers) but unique when
 * sent. The rest of PUR (contacts, items/prices, POs) comes later.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable('pur_suppliers', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    t.string('code', 20).notNullable().unique('uq_pur_suppliers_code');
    t.string('name', 200).notNullable();

    t.string('tax_registration_no', 50).nullable();
    t.string('phone', 30).nullable();
    t.string('email', 150).nullable();
    t.integer('payment_terms_days').notNullable().defaultTo(0);
    t.string('category', 50).nullable();

    t.string('status', 20).notNullable().defaultTo('active');
    t.string('blacklist_reason', 500).nullable();

    /*
     * The supplier's own AP sub-account (under the `accounts_payable`
     * mapping). NULL until accounting is set up.
     */
    t.uuid('payable_account_id')
      .nullable()
      .unique('uq_pur_suppliers_payable_account')
      .references('id')
      .inTable(`${APP_SCHEMA}.acc_accounts`)
      .onDelete('RESTRICT');

    t.timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());
    t.uuid('created_by').nullable();
    t.timestamp('updated_at', { useTz: true }).nullable();
    t.uuid('updated_by').nullable();
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.pur_suppliers
    ADD CONSTRAINT chk_pur_suppliers_status CHECK (
      status IN ('active', 'inactive', 'blacklisted')
    ),
    ADD CONSTRAINT chk_pur_suppliers_terms CHECK (payment_terms_days >= 0)
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_pur_suppliers_tax
    ON ${APP_SCHEMA}.pur_suppliers (tax_registration_no)
    WHERE tax_registration_no IS NOT NULL
  `);

  /*
   * The supplier of a receipt (credit side of its journal entry).
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('inv_stock_movements', (t) => {
      t.uuid('supplier_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.pur_suppliers`)
        .onDelete('RESTRICT');
    });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('inv_stock_movements', (t) => {
      t.dropColumn('supplier_id');
    });

  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('pur_suppliers');
}
