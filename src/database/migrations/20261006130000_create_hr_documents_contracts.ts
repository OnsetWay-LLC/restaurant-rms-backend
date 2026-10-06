import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * FR-HRM-002 — employee documents and expiry dates.
 * FR-HRM-003 — employment contracts and renewals (BR-HRM-04).
 * No tenant_id / branch_id: one database per restaurant, and the branch
 * scope follows the employee's current branch.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('hr_employee_documents', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

      table
        .uuid('employee_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.hr_employees`)
        .onDelete('RESTRICT');

      table.string('document_type', 50).notNullable();
      table.string('document_number', 100).nullable();
      table.date('issue_date').nullable();
      table.date('expiry_date').nullable();
      table.string('notes', 500).nullable();

      /*
       * Attachment kept on the server disk (path relative to the
       * storage root); downloaded through an authorized endpoint.
       */
      table.text('file_path').nullable();
      table.string('file_name', 255).nullable();
      table.string('file_mime', 100).nullable();
      table.integer('file_size').nullable();

      table.string('status', 20).notNullable().defaultTo('active');

      table.uuid('created_by').nullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();

      table.index(['employee_id'], 'idx_hr_employee_documents_employee');
      table.index(['expiry_date'], 'idx_hr_employee_documents_expiry');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_employee_documents
    ADD CONSTRAINT chk_hr_employee_documents_status
      CHECK (status IN ('active', 'archived')),
    ADD CONSTRAINT chk_hr_employee_documents_dates
      CHECK (expiry_date IS NULL OR issue_date IS NULL OR expiry_date >= issue_date)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('hr_contracts', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

      table
        .uuid('employee_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.hr_employees`)
        .onDelete('RESTRICT');

      table.string('contract_type', 20).notNullable();
      table.date('start_date').notNullable();
      table.date('end_date').nullable();
      table.decimal('base_salary', 18, 4).notNullable();
      table.string('currency_code', 3).notNullable();
      table.jsonb('allowances').notNullable().defaultTo('{}');
      table.string('status', 20).notNullable().defaultTo('active');

      table
        .uuid('previous_contract_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.hr_contracts`)
        .onDelete('RESTRICT');

      table.date('termination_date').nullable();
      table.string('termination_reason', 500).nullable();
      table.string('notes', 500).nullable();

      table.uuid('created_by').nullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();

      table.index(
        ['employee_id', 'status'],
        'idx_hr_contracts_employee_status',
      );
      table.index(['end_date'], 'idx_hr_contracts_end_date');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_contracts
    ADD CONSTRAINT chk_hr_contracts_type
      CHECK (contract_type IN ('permanent', 'fixed_term', 'probation', 'part_time')),
    ADD CONSTRAINT chk_hr_contracts_status
      CHECK (status IN ('active', 'expired', 'terminated')),
    ADD CONSTRAINT chk_hr_contracts_dates
      CHECK (end_date IS NULL OR end_date >= start_date),
    ADD CONSTRAINT chk_hr_contracts_salary
      CHECK (base_salary >= 0)
  `);

  /*
   * BR-HRM-04 — one active contract per employee.
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_hr_contracts_one_active
    ON ${APP_SCHEMA}.hr_contracts (employee_id)
    WHERE status = 'active'
  `);

  /*
   * A contract is renewed at most once (the chain stays linear).
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_hr_contracts_previous
    ON ${APP_SCHEMA}.hr_contracts (previous_contract_id)
    WHERE previous_contract_id IS NOT NULL
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('hr_contracts');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('hr_employee_documents');
}
