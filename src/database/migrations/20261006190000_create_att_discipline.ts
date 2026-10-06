import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * Phase 4 — FR-ATT-023 (absence), FR-ATT-024 (repeated lateness),
 * FR-HRM-009 (penalties / incentives), FR-ATT-026 (monthly sheet).
 * Project decisions (2026-10-06):
 * - an unauthorized absence uses one day of the annual leave
 *   (conversion target); without balance it becomes a salary deduction;
 * - lateness penalties follow an editable tier policy and wait for HR;
 * - manual penalties / incentives: the branch manager records, HR
 *   approves;
 * - the monthly sheet: branch manager then HR; then the month is locked.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_absence_records', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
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
      table.date('work_date').notNullable();
      table.uuid('shift_assignment_id').nullable();
      table.uuid('leave_type_id').nullable();
      table.decimal('deducted_leave_days', 6, 2).notNullable().defaultTo(0);
      table.decimal('salary_deduction_days', 6, 2).notNullable().defaultTo(0);
      table.timestamp('voided_at', { useTz: true }).nullable();
      table.uuid('voided_by').nullable();
      table.string('void_reason', 500).nullable();
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.index(['branch_id', 'work_date'], 'idx_att_absence_branch_day');
    });

  await knex.raw(`
    CREATE UNIQUE INDEX uq_att_absence_active
    ON ${APP_SCHEMA}.att_absence_records (employee_id, work_date)
    WHERE voided_at IS NULL
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_lateness_policy_tiers', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.integer('tier_level').notNullable().unique();
      table.integer('min_occurrences').notNullable();
      /*
       * warning | written_warning | salary_deduction
       */
      table.string('penalty_type', 20).notNullable();
      table.decimal('penalty_days', 6, 2).notNullable().defaultTo(0);
      table.boolean('is_active').notNullable().defaultTo(true);
      table.uuid('updated_by').nullable();
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_lateness_policy_tiers
    ADD CONSTRAINT chk_att_lateness_tiers
      CHECK (tier_level > 0 AND min_occurrences > 0
        AND penalty_type IN ('warning', 'written_warning', 'salary_deduction')
        AND penalty_days >= 0)
  `);

  await knex('att_lateness_policy_tiers')
    .withSchema(APP_SCHEMA)
    .insert([
      {
        tier_level: 1,
        min_occurrences: 3,
        penalty_type: 'warning',
        penalty_days: 0,
      },
      {
        tier_level: 2,
        min_occurrences: 5,
        penalty_type: 'salary_deduction',
        penalty_days: 0.5,
      },
      {
        tier_level: 3,
        min_occurrences: 7,
        penalty_type: 'salary_deduction',
        penalty_days: 1,
      },
    ]);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('hr_disciplinary_actions', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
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
      /*
       * penalty | incentive
       */
      table.string('action_type', 20).notNullable();
      /*
       * warning | written_warning | deduction | bonus
       */
      table.string('category', 20).notNullable();
      table.string('reason', 500).notNullable();
      table.decimal('amount', 18, 4).nullable();
      table.decimal('days', 6, 2).nullable();
      table.date('period_month').notNullable();
      /*
       * manual | lateness_policy
       */
      table.string('source', 20).notNullable().defaultTo('manual');
      table.integer('lateness_tier_level').nullable();
      table.integer('lateness_count').nullable();
      table.string('status', 20).notNullable().defaultTo('pending_approval');
      table.uuid('decided_by').nullable();
      table.timestamp('decided_at', { useTz: true }).nullable();
      table.string('rejection_reason', 500).nullable();
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.index(['branch_id', 'status'], 'idx_hr_disciplinary_branch_status');
      table.index(
        ['employee_id', 'period_month'],
        'idx_hr_disciplinary_employee_month',
      );
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_disciplinary_actions
    ADD CONSTRAINT chk_hr_disciplinary_type
      CHECK (action_type IN ('penalty', 'incentive')),
    ADD CONSTRAINT chk_hr_disciplinary_category
      CHECK (category IN ('warning', 'written_warning', 'deduction', 'bonus')),
    ADD CONSTRAINT chk_hr_disciplinary_status
      CHECK (status IN ('pending_approval', 'approved', 'rejected', 'cancelled')),
    ADD CONSTRAINT chk_hr_disciplinary_values
      CHECK ((amount IS NULL OR amount > 0) AND (days IS NULL OR days > 0)),
    ADD CONSTRAINT chk_hr_disciplinary_reason CHECK (length(trim(reason)) > 0)
  `);

  /*
   * One lateness penalty per employee, month and tier.
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_hr_disciplinary_lateness
    ON ${APP_SCHEMA}.hr_disciplinary_actions (employee_id, period_month, lateness_tier_level)
    WHERE source = 'lateness_policy' AND status <> 'cancelled'
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_monthly_sheets', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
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
      table.date('period_month').notNullable();
      table.integer('scheduled_days').notNullable().defaultTo(0);
      table.integer('worked_days').notNullable().defaultTo(0);
      table.integer('net_minutes').notNullable().defaultTo(0);
      table.integer('late_days').notNullable().defaultTo(0);
      table.integer('late_minutes').notNullable().defaultTo(0);
      table.integer('early_leave_minutes').notNullable().defaultTo(0);
      table.integer('approved_overtime_minutes').notNullable().defaultTo(0);
      table
        .decimal('approved_overtime_weighted_minutes', 10, 2)
        .notNullable()
        .defaultTo(0);
      table.integer('absence_days').notNullable().defaultTo(0);
      table.decimal('paid_leave_days', 6, 2).notNullable().defaultTo(0);
      table.decimal('unpaid_leave_days', 6, 2).notNullable().defaultTo(0);
      table.integer('short_leave_minutes').notNullable().defaultTo(0);
      table.integer('incomplete_days').notNullable().defaultTo(0);
      /*
       * draft → manager_approved → approved (locked)
       */
      table.string('status', 20).notNullable().defaultTo('draft');
      table.uuid('manager_approved_by').nullable();
      table.timestamp('manager_approved_at', { useTz: true }).nullable();
      table.uuid('hr_approved_by').nullable();
      table.timestamp('hr_approved_at', { useTz: true }).nullable();
      table.string('rejection_reason', 500).nullable();
      table.uuid('generated_by').nullable();
      table
        .timestamp('generated_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.unique(['employee_id', 'period_month'], {
        indexName: 'uq_att_monthly_sheets',
      });
      table.index(
        ['branch_id', 'period_month'],
        'idx_att_monthly_sheets_branch',
      );
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_monthly_sheets
    ADD CONSTRAINT chk_att_monthly_sheets_status
      CHECK (status IN ('draft', 'manager_approved', 'approved'))
  `);

  /*
   * New ledger lines and deduction source for absences.
   */
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_leave_ledger DROP CONSTRAINT chk_att_leave_ledger_type;
    ALTER TABLE ${APP_SCHEMA}.att_leave_ledger ADD CONSTRAINT chk_att_leave_ledger_type
      CHECK (transaction_type IN ('allocation', 'manual_adjustment', 'consumption',
        'excess_to_salary_deduction', 'unpaid_to_salary_deduction',
        'conversion_consumption', 'conversion_to_salary_deduction', 'reversal',
        'absence_consumption', 'absence_to_salary_deduction'));
    ALTER TABLE ${APP_SCHEMA}.hr_salary_deductions DROP CONSTRAINT chk_hr_salary_deductions_source;
    ALTER TABLE ${APP_SCHEMA}.hr_salary_deductions ADD CONSTRAINT chk_hr_salary_deductions_source
      CHECK (source_type IN ('leave_excess', 'unpaid_leave', 'short_leave_conversion', 'absence'));
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_salary_deductions DROP CONSTRAINT chk_hr_salary_deductions_source;
    ALTER TABLE ${APP_SCHEMA}.hr_salary_deductions ADD CONSTRAINT chk_hr_salary_deductions_source
      CHECK (source_type IN ('leave_excess', 'unpaid_leave', 'short_leave_conversion'));
    ALTER TABLE ${APP_SCHEMA}.att_leave_ledger DROP CONSTRAINT chk_att_leave_ledger_type;
    ALTER TABLE ${APP_SCHEMA}.att_leave_ledger ADD CONSTRAINT chk_att_leave_ledger_type
      CHECK (transaction_type IN ('allocation', 'manual_adjustment', 'consumption',
        'excess_to_salary_deduction', 'unpaid_to_salary_deduction',
        'conversion_consumption', 'conversion_to_salary_deduction', 'reversal'));
  `);

  for (const table of [
    'att_monthly_sheets',
    'hr_disciplinary_actions',
    'att_lateness_policy_tiers',
    'att_absence_records',
  ]) {
    await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(table);
  }
}
