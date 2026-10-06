import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * ATT core (FR-ATT-001..009, FR-HRM-006).
 * Project adaptations:
 * - no tenant_id (one database per restaurant);
 * - geofence + IP networks + grace + overtime policy + default hours
 *   live in one row per branch (att_branch_settings);
 * - break policy lives on the shift template;
 * - punches are made from our own system and verified by the branch
 *   network (IP) and / or GPS.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_branch_settings', (table) => {
      table
        .uuid('branch_id')
        .primary()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');

      /*
       * ip | gps | ip_or_gps | ip_and_gps
       */
      table.string('check_in_mode', 20).notNullable().defaultTo('ip');
      table.specificType('allowed_ips', 'text[]').notNullable().defaultTo('{}');

      table.decimal('center_lat', 9, 6).nullable();
      table.decimal('center_lng', 9, 6).nullable();
      table.integer('radius_meters').notNullable().defaultTo(100);
      table.integer('accuracy_margin_meters').notNullable().defaultTo(20);

      table.integer('late_grace_minutes').notNullable().defaultTo(0);
      table.integer('early_leave_grace_minutes').notNullable().defaultTo(0);
      table.integer('default_standard_minutes').notNullable().defaultTo(480);
      table
        .specificType('weekly_off_days', 'smallint[]')
        .notNullable()
        .defaultTo('{5}');

      table
        .integer('overtime_min_threshold_minutes')
        .notNullable()
        .defaultTo(15);
      table.decimal('normal_day_multiplier', 4, 2).notNullable().defaultTo(1.5);
      table.decimal('weekly_off_multiplier', 4, 2).notNullable().defaultTo(2);
      table
        .decimal('public_holiday_multiplier', 4, 2)
        .notNullable()
        .defaultTo(2);

      table.uuid('updated_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_branch_settings
    ADD CONSTRAINT chk_att_settings_mode
      CHECK (check_in_mode IN ('ip', 'gps', 'ip_or_gps', 'ip_and_gps')),
    ADD CONSTRAINT chk_att_settings_numbers
      CHECK (radius_meters > 0 AND accuracy_margin_meters >= 0
        AND late_grace_minutes >= 0 AND early_leave_grace_minutes >= 0
        AND default_standard_minutes > 0 AND overtime_min_threshold_minutes >= 0)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_shift_templates', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

      table
        .uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');

      table.string('name', 100).notNullable();
      table.time('start_time').notNullable();
      table.time('end_time').notNullable();

      /*
       * 0 = Sunday ... 6 = Saturday. Used by bulk assignment.
       */
      table
        .specificType('days_of_week', 'smallint[]')
        .notNullable()
        .defaultTo('{0,1,2,3,4,5,6}');

      table.integer('standard_minutes').notNullable();

      /*
       * Break policy (FR-ATT-008): paid / unpaid and maximum minutes.
       */
      table.string('break_type', 10).notNullable().defaultTo('unpaid');
      table.integer('break_max_minutes').nullable();

      /*
       * Overrides of the branch grace (BR-ATT-10).
       */
      table.integer('late_grace_minutes').nullable();
      table.integer('early_leave_grace_minutes').nullable();

      table.boolean('is_active').notNullable().defaultTo(true);

      table.uuid('created_by').nullable();
      table.uuid('updated_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();

      table.index(['branch_id', 'is_active'], 'idx_att_shift_templates_branch');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_shift_templates
    ADD CONSTRAINT chk_att_templates_break CHECK (break_type IN ('paid', 'unpaid')),
    ADD CONSTRAINT chk_att_templates_numbers
      CHECK (standard_minutes > 0
        AND (break_max_minutes IS NULL OR break_max_minutes > 0)
        AND (late_grace_minutes IS NULL OR late_grace_minutes >= 0)
        AND (early_leave_grace_minutes IS NULL OR early_leave_grace_minutes >= 0)),
    ADD CONSTRAINT chk_att_templates_times CHECK (start_time <> end_time)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_shift_assignments', (table) => {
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
        .uuid('shift_template_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.att_shift_templates`)
        .onDelete('RESTRICT');

      table.date('work_date').notNullable();
      table.timestamp('planned_start_at', { useTz: true }).notNullable();
      table.timestamp('planned_end_at', { useTz: true }).notNullable();

      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.unique(['employee_id', 'work_date', 'planned_start_at'], {
        indexName: 'uq_att_shift_assignments_slot',
      });
      table.index(
        ['branch_id', 'work_date'],
        'idx_att_shift_assignments_branch',
      );
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_shift_assignments
    ADD CONSTRAINT chk_att_assignments_times CHECK (planned_end_at > planned_start_at)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_check_ins', (table) => {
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

      table
        .uuid('shift_assignment_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.att_shift_assignments`)
        .onDelete('RESTRICT');

      /*
       * check_in | check_out | break_start | break_end
       */
      table.string('direction', 20).notNullable();

      /*
       * self_service | correction
       */
      table.string('method', 20).notNullable();

      /*
       * BR-ATT-01 — the official time: server time for a punch, the
       * approved time for a correction.
       */
      table.timestamp('occurred_at', { useTz: true }).notNullable();
      table
        .timestamp('server_received_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('client_occurred_at', { useTz: true }).nullable();

      /*
       * ip | gps | ip_and_gps | correction
       */
      table.string('verified_by', 20).notNullable();
      table.string('client_ip', 64).nullable();
      table.decimal('geo_lat', 9, 6).nullable();
      table.decimal('geo_lng', 9, 6).nullable();
      table.integer('geo_accuracy_meters').nullable();
      table.integer('distance_meters').nullable();

      table.uuid('client_generated_id').nullable();
      table.uuid('correction_request_id').nullable();

      table.timestamp('voided_at', { useTz: true }).nullable();
      table.uuid('voided_by_correction_id').nullable();

      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.index(
        ['employee_id', 'work_date'],
        'idx_att_check_ins_employee_day',
      );
      table.index(['branch_id', 'work_date'], 'idx_att_check_ins_branch_day');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_check_ins
    ADD CONSTRAINT chk_att_check_ins_direction
      CHECK (direction IN ('check_in', 'check_out', 'break_start', 'break_end')),
    ADD CONSTRAINT chk_att_check_ins_method
      CHECK (method IN ('self_service', 'correction')),
    ADD CONSTRAINT chk_att_check_ins_verified
      CHECK (verified_by IN ('ip', 'gps', 'ip_and_gps', 'correction'))
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX uq_att_check_ins_client_id
    ON ${APP_SCHEMA}.att_check_ins (client_generated_id)
    WHERE client_generated_id IS NOT NULL
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_correction_requests', (table) => {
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
        .uuid('check_in_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.att_check_ins`)
        .onDelete('RESTRICT');

      table.date('work_date').notNullable();
      table.string('requested_direction', 20).notNullable();
      table.timestamp('requested_time', { useTz: true }).notNullable();
      table.string('reason', 500).notNullable();

      table.string('status', 20).notNullable().defaultTo('pending_approval');
      table.uuid('approver_id').nullable();
      table.timestamp('decided_at', { useTz: true }).nullable();
      table.string('rejection_reason', 500).nullable();

      table
        .uuid('created_check_in_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.att_check_ins`)
        .onDelete('RESTRICT');

      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.index(['branch_id', 'status'], 'idx_att_corrections_branch_status');
      table.index(['employee_id', 'work_date'], 'idx_att_corrections_employee');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_correction_requests
    ADD CONSTRAINT chk_att_corrections_direction
      CHECK (requested_direction IN ('check_in', 'check_out', 'break_start', 'break_end')),
    ADD CONSTRAINT chk_att_corrections_status
      CHECK (status IN ('pending_approval', 'approved', 'rejected'))
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_daily_summaries', (table) => {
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

      table
        .uuid('shift_assignment_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.att_shift_assignments`)
        .onDelete('SET NULL');

      table.timestamp('planned_start_at', { useTz: true }).nullable();
      table.timestamp('planned_end_at', { useTz: true }).nullable();
      table.timestamp('first_check_in_at', { useTz: true }).nullable();
      table.timestamp('last_check_out_at', { useTz: true }).nullable();

      table.integer('standard_minutes').notNullable().defaultTo(0);
      table.integer('worked_minutes').notNullable().defaultTo(0);
      table.integer('break_minutes').notNullable().defaultTo(0);
      table.integer('deducted_break_minutes').notNullable().defaultTo(0);
      table.integer('net_minutes').notNullable().defaultTo(0);
      table.integer('late_minutes').notNullable().defaultTo(0);
      table.integer('early_leave_minutes').notNullable().defaultTo(0);
      table.integer('overtime_minutes').notNullable().defaultTo(0);

      table.string('day_type', 20).notNullable().defaultTo('normal_day');
      table.string('status', 30).notNullable().defaultTo('computed');
      table.specificType('flags', 'text[]').notNullable().defaultTo('{}');

      table
        .timestamp('computed_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.unique(['employee_id', 'work_date'], {
        indexName: 'uq_att_daily_summaries_employee_day',
      });
      table.index(['branch_id', 'work_date'], 'idx_att_daily_summaries_branch');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_daily_summaries
    ADD CONSTRAINT chk_att_summaries_day_type
      CHECK (day_type IN ('normal_day', 'weekly_off', 'public_holiday')),
    ADD CONSTRAINT chk_att_summaries_status
      CHECK (status IN ('computed', 'flagged_for_review'))
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('att_overtime_records', (table) => {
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
      table.integer('overtime_minutes').notNullable();
      table.string('day_type', 20).notNullable();
      table.decimal('multiplier', 4, 2).notNullable();

      table.string('status', 20).notNullable().defaultTo('pending_approval');
      table.uuid('approver_id').nullable();
      table.timestamp('decided_at', { useTz: true }).nullable();
      table.string('rejection_reason', 500).nullable();

      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();

      table.unique(['employee_id', 'work_date'], {
        indexName: 'uq_att_overtime_employee_day',
      });
      table.index(['branch_id', 'status'], 'idx_att_overtime_branch_status');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.att_overtime_records
    ADD CONSTRAINT chk_att_overtime_status
      CHECK (status IN ('pending_approval', 'approved', 'rejected')),
    ADD CONSTRAINT chk_att_overtime_minutes CHECK (overtime_minutes > 0)
  `);
}

export async function down(knex: Knex): Promise<void> {
  for (const table of [
    'att_overtime_records',
    'att_daily_summaries',
    'att_correction_requests',
    'att_check_ins',
    'att_shift_assignments',
    'att_shift_templates',
    'att_branch_settings',
  ]) {
    await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(table);
  }
}
