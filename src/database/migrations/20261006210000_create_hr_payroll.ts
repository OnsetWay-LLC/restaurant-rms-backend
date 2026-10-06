import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * Phase 5 — payroll (FR-HRM-010, 011, 015, 016, 017).
 * Project decisions (2026-10-06):
 * - one payroll run per month, prepared at the head office branch,
 *   covering the employees of all branches;
 * - social security only (employee % + employer %), editable rates with
 *   an effective date; allowances are not subject to social security;
 * - no income tax brackets;
 * - day value = base / day_divisor, hour value = day / hours_per_day
 *   (settings; values to be confirmed by the team lead);
 * - the journal entry goes to salaries expense.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('hr_payroll_settings', (table) => {
      table.smallint('id').primary().defaultTo(1);
      table.integer('day_divisor').notNullable().defaultTo(30);
      table.decimal('hours_per_day', 5, 2).notNullable().defaultTo(8);
      table.uuid('updated_by').nullable();
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_payroll_settings
    ADD CONSTRAINT chk_hr_payroll_settings_single CHECK (id = 1),
    ADD CONSTRAINT chk_hr_payroll_settings_values
      CHECK (day_divisor BETWEEN 1 AND 31 AND hours_per_day > 0 AND hours_per_day <= 24)
  `);

  await knex('hr_payroll_settings').withSchema(APP_SCHEMA).insert({ id: 1 });

  /*
   * BR-HRM-12 / 25 — rates read by effective date; never deleted.
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('hr_social_security_rates', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.date('effective_from').notNullable().unique();
      table.decimal('employee_rate', 6, 4).notNullable();
      table.decimal('employer_rate', 6, 4).notNullable();
      table.string('notes', 500).nullable();
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_social_security_rates
    ADD CONSTRAINT chk_hr_ss_rates
      CHECK (employee_rate >= 0 AND employee_rate <= 100 AND employer_rate >= 0 AND employer_rate <= 100)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('hr_payroll_runs', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.date('period_month').notNullable();
      table
        .uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');
      /*
       * draft → pending_approval → posted | cancelled
       */
      table.string('status', 20).notNullable().defaultTo('draft');
      table.integer('employee_count').notNullable().defaultTo(0);
      table.decimal('total_earnings', 18, 4).notNullable().defaultTo(0);
      table.decimal('total_deductions', 18, 4).notNullable().defaultTo(0);
      table.decimal('total_gross', 18, 4).notNullable().defaultTo(0);
      table.decimal('total_employee_ss', 18, 4).notNullable().defaultTo(0);
      table.decimal('total_employer_ss', 18, 4).notNullable().defaultTo(0);
      table.decimal('total_net', 18, 4).notNullable().defaultTo(0);
      table.string('currency_code', 3).notNullable();
      table.decimal('ss_employee_rate', 6, 4).nullable();
      table.decimal('ss_employer_rate', 6, 4).nullable();
      table.integer('day_divisor').nullable();
      table.decimal('hours_per_day', 5, 2).nullable();
      table.uuid('journal_entry_id').nullable();
      table.timestamp('calculated_at', { useTz: true }).nullable();
      table.uuid('calculated_by').nullable();
      table.timestamp('submitted_at', { useTz: true }).nullable();
      table.uuid('submitted_by').nullable();
      table.timestamp('approved_at', { useTz: true }).nullable();
      table.uuid('approved_by').nullable();
      table.string('rejection_reason', 500).nullable();
      table.timestamp('cancelled_at', { useTz: true }).nullable();
      table.uuid('cancelled_by').nullable();
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_payroll_runs
    ADD CONSTRAINT chk_hr_payroll_runs_status
      CHECK (status IN ('draft', 'pending_approval', 'posted', 'cancelled'))
  `);

  /*
   * BR-HRM-19 — one open / posted run per month.
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_hr_payroll_runs_period
    ON ${APP_SCHEMA}.hr_payroll_runs (period_month)
    WHERE status <> 'cancelled'
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('hr_payroll_lines', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('payroll_run_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.hr_payroll_runs`)
        .onDelete('CASCADE');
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
      table.decimal('payable_days', 6, 2).notNullable();
      table.decimal('base_salary', 18, 4).notNullable();
      table.decimal('allowances_amount', 18, 4).notNullable().defaultTo(0);
      table.decimal('overtime_amount', 18, 4).notNullable().defaultTo(0);
      table.decimal('bonus_amount', 18, 4).notNullable().defaultTo(0);
      table
        .decimal('attendance_deduction_amount', 18, 4)
        .notNullable()
        .defaultTo(0);
      table.decimal('penalty_amount', 18, 4).notNullable().defaultTo(0);
      table.decimal('gross_pay', 18, 4).notNullable();
      table.decimal('social_security_base', 18, 4).notNullable().defaultTo(0);
      table.decimal('employee_ss', 18, 4).notNullable().defaultTo(0);
      table.decimal('employer_ss', 18, 4).notNullable().defaultTo(0);
      table.decimal('net_pay', 18, 4).notNullable();
      table.decimal('day_value', 18, 4).notNullable();
      table.decimal('hour_value', 18, 4).notNullable();
      table.jsonb('components').notNullable().defaultTo('[]');
      table.string('bank_name', 100).nullable();
      table.string('bank_iban', 50).nullable();
      table.specificType('warnings', 'text[]').notNullable().defaultTo('{}');
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.unique(['payroll_run_id', 'employee_id'], {
        indexName: 'uq_hr_payroll_lines_run_employee',
      });
      table.index(['employee_id'], 'idx_hr_payroll_lines_employee');
    });

  /*
   * Automatic payroll journal entry type.
   */
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries DROP CONSTRAINT chk_acc_journal_entries_type;
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries ADD CONSTRAINT chk_acc_journal_entries_type
      CHECK (entry_type IN ('manual', 'inventory', 'reversal', 'payroll'));
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries DROP CONSTRAINT chk_acc_journal_entries_type;
    ALTER TABLE ${APP_SCHEMA}.acc_journal_entries ADD CONSTRAINT chk_acc_journal_entries_type
      CHECK (entry_type IN ('manual', 'inventory', 'reversal'));
  `);
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('hr_payroll_lines');
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists('hr_payroll_runs');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('hr_social_security_rates');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('hr_payroll_settings');
}
