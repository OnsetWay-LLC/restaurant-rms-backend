import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * ATT leaves (FR-ATT-010..021).
 * Project decisions (2026-10-06):
 * - default leave types + the owner adds more; HR sets the yearly days
 *   and allocates them to all employees;
 * - approval: HR first, then the branch manager;
 * - short leaves (hours) have no monthly cap; every full working day
 *   of accumulated hours becomes one day of the conversion-target
 *   leave (annual), fractions carry forward;
 * - a leave above the balance is approved with a salary deduction
 *   (extra permission). Deductions are stored as instructions for the
 *   payroll phase (hr_salary_deductions).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_leave_types', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.string('code', 30).notNullable().unique();
      table.string('name', 100).notNullable();
      table.boolean('is_paid').notNullable().defaultTo(true);
      table.decimal('annual_days', 6, 2).notNullable().defaultTo(0);
      table.integer('max_consecutive_days').nullable();
      table.boolean('allow_excess_as_deduction').notNullable().defaultTo(true);
      table.boolean('is_conversion_target').notNullable().defaultTo(false);
      /*
       * true = calendar days (weekly off days count too).
       */
      table.boolean('counts_weekly_off').notNullable().defaultTo(false);
      table.boolean('is_system').notNullable().defaultTo(false);
      table.boolean('is_active').notNullable().defaultTo(true);
      table.integer('sort_order').notNullable().defaultTo(100);
      table.uuid('created_by').nullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_leave_types
    ADD CONSTRAINT chk_att_leave_types_days
      CHECK (annual_days >= 0 AND (max_consecutive_days IS NULL OR max_consecutive_days > 0))
  `);

  /*
   * BR-ATT-26 — one conversion target.
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_att_leave_types_conversion_target
    ON ${APP_SCHEMA}.att_leave_types (is_conversion_target)
    WHERE is_conversion_target = true
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_leave_entitlements', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('employee_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.hr_employees`)
        .onDelete('RESTRICT');
      table
        .uuid('leave_type_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.att_leave_types`)
        .onDelete('RESTRICT');
      table.smallint('year').notNullable();
      table.decimal('allocated_days', 6, 2).notNullable();
      table.decimal('used_days', 6, 2).notNullable().defaultTo(0);
      table.uuid('created_by').nullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.unique(['employee_id', 'leave_type_id', 'year'], {
        indexName: 'uq_att_leave_entitlements_employee_type_year',
      });
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_leave_entitlements
    ADD CONSTRAINT chk_att_leave_entitlements_days
      CHECK (allocated_days >= 0 AND used_days >= 0 AND used_days <= allocated_days)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_leave_requests', (table) => {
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
      table
        .uuid('leave_type_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.att_leave_types`)
        .onDelete('RESTRICT');
      table.date('start_date').notNullable();
      table.date('end_date').notNullable();
      table.decimal('days_count', 6, 2).notNullable();
      table.decimal('covered_days', 6, 2).notNullable().defaultTo(0);
      table.decimal('excess_days', 6, 2).notNullable().defaultTo(0);
      table.string('reason', 500).nullable();
      /*
       * pending_hr → pending_manager → approved | rejected | cancelled
       */
      table.string('status', 20).notNullable().defaultTo('pending_hr');
      table.uuid('hr_decided_by').nullable();
      table.timestamp('hr_decided_at', { useTz: true }).nullable();
      table.uuid('manager_decided_by').nullable();
      table.timestamp('manager_decided_at', { useTz: true }).nullable();
      table.string('rejection_reason', 500).nullable();
      table.uuid('cancelled_by').nullable();
      table.timestamp('cancelled_at', { useTz: true }).nullable();
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.index(
        ['employee_id', 'start_date'],
        'idx_att_leave_requests_employee',
      );
      table.index(
        ['branch_id', 'status'],
        'idx_att_leave_requests_branch_status',
      );
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_leave_requests
    ADD CONSTRAINT chk_att_leave_requests_status
      CHECK (status IN ('pending_hr', 'pending_manager', 'approved', 'rejected', 'cancelled')),
    ADD CONSTRAINT chk_att_leave_requests_dates CHECK (end_date >= start_date),
    ADD CONSTRAINT chk_att_leave_requests_days
      CHECK (days_count > 0 AND covered_days >= 0 AND excess_days >= 0)
  `);

  /*
   * BR-ATT-33 / 34 — append-only ledger; balance_after at the time.
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_leave_ledger', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('employee_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.hr_employees`)
        .onDelete('RESTRICT');
      table
        .uuid('leave_type_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.att_leave_types`)
        .onDelete('RESTRICT');
      table.smallint('year').notNullable();
      table.string('transaction_type', 40).notNullable();
      table.decimal('amount_days', 6, 2).notNullable();
      table.decimal('balance_after', 6, 2).notNullable();
      table.string('reference_type', 30).nullable();
      table.uuid('reference_id').nullable();
      table.string('reason', 500).nullable();
      table.uuid('created_by').nullable();
      table
        .timestamp('occurred_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.index(
        ['employee_id', 'leave_type_id', 'year'],
        'idx_att_leave_ledger_employee',
      );
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_leave_ledger
    ADD CONSTRAINT chk_att_leave_ledger_type
      CHECK (transaction_type IN ('allocation', 'manual_adjustment', 'consumption',
        'excess_to_salary_deduction', 'unpaid_to_salary_deduction',
        'conversion_consumption', 'conversion_to_salary_deduction', 'reversal'))
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_short_leave_requests', (table) => {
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
      table.date('request_date').notNullable();
      table.time('start_time').notNullable();
      table.time('end_time').notNullable();
      table.integer('minutes').notNullable();
      table.string('reason', 500).nullable();
      table.string('status', 20).notNullable().defaultTo('pending_hr');
      table.uuid('hr_decided_by').nullable();
      table.timestamp('hr_decided_at', { useTz: true }).nullable();
      table.uuid('manager_decided_by').nullable();
      table.timestamp('manager_decided_at', { useTz: true }).nullable();
      table.string('rejection_reason', 500).nullable();
      table.uuid('cancelled_by').nullable();
      table.timestamp('cancelled_at', { useTz: true }).nullable();
      table.date('converted_period').nullable();
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.index(
        ['employee_id', 'request_date'],
        'idx_att_short_leaves_employee',
      );
      table.index(
        ['branch_id', 'status'],
        'idx_att_short_leaves_branch_status',
      );
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_short_leave_requests
    ADD CONSTRAINT chk_att_short_leaves_status
      CHECK (status IN ('pending_hr', 'pending_manager', 'approved', 'rejected', 'cancelled')),
    ADD CONSTRAINT chk_att_short_leaves_times CHECK (end_time > start_time AND minutes > 0)
  `);

  /*
   * FR-ATT-016 — one processing per employee and month (BR-ATT-25).
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_short_leave_periods', (table) => {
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
      table.integer('requested_minutes').notNullable();
      table.integer('carried_in_minutes').notNullable();
      table.integer('day_minutes').notNullable();
      table.integer('converted_days').notNullable();
      table.decimal('deducted_from_leave_days', 6, 2).notNullable();
      table.decimal('salary_deduction_days', 6, 2).notNullable();
      table.integer('carried_out_minutes').notNullable();
      table.uuid('processed_by').nullable();
      table
        .timestamp('processed_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.unique(['employee_id', 'period_month'], {
        indexName: 'uq_att_short_leave_periods',
      });
    });

  /*
   * Instructions for the payroll phase (BR-ATT-24: ATT does not
   * compute money; it hands over days).
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('hr_salary_deductions', (table) => {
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
       * leave_excess | unpaid_leave | short_leave_conversion
       */
      table.string('source_type', 30).notNullable();
      table.uuid('source_id').notNullable();
      table.date('period_month').notNullable();
      table.decimal('days', 6, 2).notNullable();
      table.string('status', 20).notNullable().defaultTo('pending');
      table.uuid('payroll_run_id').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.index(
        ['employee_id', 'period_month'],
        'idx_hr_salary_deductions_employee',
      );
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_salary_deductions
    ADD CONSTRAINT chk_hr_salary_deductions_source
      CHECK (source_type IN ('leave_excess', 'unpaid_leave', 'short_leave_conversion')),
    ADD CONSTRAINT chk_hr_salary_deductions_status
      CHECK (status IN ('pending', 'applied', 'cancelled')),
    ADD CONSTRAINT chk_hr_salary_deductions_days CHECK (days > 0)
  `);

  /*
   * The daily summary knows about leaves.
   */
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('att_daily_summaries', (table) => {
      table.uuid('leave_request_id').nullable();
      table.integer('short_leave_minutes').notNullable().defaultTo(0);
    });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .alterTable('att_daily_summaries', (table) => {
      table.dropColumn('leave_request_id');
      table.dropColumn('short_leave_minutes');
    });

  for (const table of [
    'hr_salary_deductions',
    'att_short_leave_periods',
    'att_short_leave_requests',
    'att_leave_ledger',
    'att_leave_requests',
    'att_leave_entitlements',
    'att_leave_types',
  ]) {
    await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(table);
  }
}
