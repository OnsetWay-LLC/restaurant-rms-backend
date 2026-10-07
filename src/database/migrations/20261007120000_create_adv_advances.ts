import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * ADV — employee advances (FR-ADV-002/004/005/007/008/009/012/013/016).
 * Project decisions (2026-10-07):
 * - no advance policy: HR sets the repayment plan for each advance;
 * - approval: branch manager → HR (sets the plan) → accountant disburses;
 * - installments are deducted by the payroll; the shortfall when the
 *   net pay cannot cover an installment is taken by the next payroll.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('adv_advance_requests', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.string('request_number', 30).notNullable().unique();
      table
        .uuid('employee_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.hr_employees`)
        .onDelete('RESTRICT');
      table
        .uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');
      table.decimal('amount', 18, 4).notNullable();
      table.string('reason', 500).notNullable();
      table.date('needed_by').nullable();
      table.string('status', 30).notNullable().defaultTo('pending_manager');
      /*
       * installments | single_payment | manual_cash — set by HR.
       */
      table.string('plan_type', 30).nullable();
      table.smallint('installments_count').nullable();
      table.date('first_due_month').nullable();
      table.decimal('remaining_balance', 18, 4).notNullable().defaultTo(0);
      table.uuid('manager_decided_by').nullable();
      table.timestamp('manager_decided_at', { useTz: true }).nullable();
      table.string('manager_note', 500).nullable();
      table.uuid('hr_decided_by').nullable();
      table.timestamp('hr_decided_at', { useTz: true }).nullable();
      table.string('hr_note', 500).nullable();
      table.string('rejection_reason', 500).nullable();
      table.uuid('rejected_by').nullable();
      table.uuid('cancelled_by').nullable();
      table.timestamp('cancelled_at', { useTz: true }).nullable();
      table
        .uuid('disbursement_account_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.acc_accounts`)
        .onDelete('RESTRICT');
      table.string('disbursement_reference', 100).nullable();
      table.uuid('disbursement_journal_entry_id').nullable();
      table.uuid('disbursed_by').nullable();
      table.timestamp('disbursed_at', { useTz: true }).nullable();
      table.timestamp('settled_at', { useTz: true }).nullable();
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.index(['employee_id', 'status'], 'idx_adv_requests_employee');
      table.index(['branch_id', 'status'], 'idx_adv_requests_branch');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.adv_advance_requests
    ADD CONSTRAINT chk_adv_requests_amount CHECK (amount > 0),
    ADD CONSTRAINT chk_adv_requests_remaining CHECK (remaining_balance >= 0),
    ADD CONSTRAINT chk_adv_requests_status CHECK (status IN
      ('pending_manager', 'pending_hr', 'approved', 'disbursed', 'settled', 'rejected', 'cancelled')),
    ADD CONSTRAINT chk_adv_requests_plan CHECK (plan_type IS NULL OR plan_type IN
      ('installments', 'single_payment', 'manual_cash'))
  `);

  /*
   * BR-ADV-03 — one open request per employee.
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_adv_requests_open
    ON ${APP_SCHEMA}.adv_advance_requests (employee_id)
    WHERE status IN ('pending_manager', 'pending_hr', 'approved')
  `);

  await knex.raw(
    `CREATE SEQUENCE IF NOT EXISTS ${APP_SCHEMA}.adv_request_number_seq`,
  );

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('adv_repayment_lines', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('advance_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.adv_advance_requests`)
        .onDelete('CASCADE');
      table
        .uuid('employee_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.hr_employees`)
        .onDelete('RESTRICT');
      table.smallint('installment_number').notNullable();
      table.date('due_month').notNullable();
      table.decimal('expected_amount', 18, 4).notNullable();
      table.decimal('paid_amount', 18, 4).notNullable().defaultTo(0);
      /*
       * upcoming | paid | cancelled. A shortfall stays on the line
       * (outstanding = expected − paid) and the next payroll takes it.
       */
      table.string('status', 20).notNullable().defaultTo('upcoming');
      table.uuid('payroll_run_id').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.unique(['advance_id', 'installment_number'], {
        indexName: 'uq_adv_repayment_lines_number',
      });
      table.index(
        ['employee_id', 'status', 'due_month'],
        'idx_adv_repayment_lines_due',
      );
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.adv_repayment_lines
    ADD CONSTRAINT chk_adv_lines_amount CHECK (expected_amount > 0 AND paid_amount >= 0),
    ADD CONSTRAINT chk_adv_lines_status CHECK (status IN ('upcoming', 'paid', 'cancelled'))
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('adv_repayment_transactions', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('advance_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.adv_advance_requests`)
        .onDelete('RESTRICT');
      table
        .uuid('line_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.adv_repayment_lines`)
        .onDelete('RESTRICT');
      table.decimal('amount', 18, 4).notNullable();
      table.string('source', 30).notNullable();
      table.uuid('payroll_run_id').nullable();
      table.uuid('account_id').nullable();
      table.string('reference', 100).nullable();
      table.uuid('journal_entry_id').nullable();
      table.string('idempotency_key', 100).nullable().unique();
      table.uuid('recorded_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.index(['advance_id'], 'idx_adv_transactions_advance');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.adv_repayment_transactions
    ADD CONSTRAINT chk_adv_transactions_amount CHECK (amount > 0),
    ADD CONSTRAINT chk_adv_transactions_source CHECK (source IN ('payroll_deduction', 'manual_cash'))
  `);

  /*
   * Payroll: advance installments are a separate deduction.
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('hr_payroll_lines', (table) => {
      table
        .decimal('advance_deduction_amount', 18, 4)
        .notNullable()
        .defaultTo(0);
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('hr_payroll_runs', (table) => {
      table
        .decimal('total_advance_deductions', 18, 4)
        .notNullable()
        .defaultTo(0);
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries DROP CONSTRAINT chk_acc_journal_entries_type;
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries ADD CONSTRAINT chk_acc_journal_entries_type
      CHECK (entry_type IN ('manual', 'inventory', 'reversal', 'payroll', 'advance'));
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries DROP CONSTRAINT chk_acc_journal_entries_type;
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries ADD CONSTRAINT chk_acc_journal_entries_type
      CHECK (entry_type IN ('manual', 'inventory', 'reversal', 'payroll'));
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('hr_payroll_runs', (table) => {
      table.dropColumn('total_advance_deductions');
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('hr_payroll_lines', (table) => {
      table.dropColumn('advance_deduction_amount');
    });

  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('adv_repayment_transactions');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('adv_repayment_lines');
  await knex.raw(
    `DROP SEQUENCE IF EXISTS ${APP_SCHEMA}.adv_request_number_seq`,
  );
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('adv_advance_requests');
}
