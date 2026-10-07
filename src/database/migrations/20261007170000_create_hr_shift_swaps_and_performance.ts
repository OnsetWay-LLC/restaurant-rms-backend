import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * Phase 6:
 * - FR-HRM-007 shift swap requests (colleague accepts, then the branch
 *   manager approves; the ATT schedule changes on approval).
 * - Performance reviews (project decision): HR defines weighted
 *   criteria, the manager scores, the employee acknowledges.
 *   BR-HRM-24: reviews never change any payroll calculation.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('hr_shift_swap_requests', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('branch_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.branches`)
        .onDelete('RESTRICT');
      table
        .uuid('requester_employee_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.hr_employees`)
        .onDelete('RESTRICT');
      table
        .uuid('requester_assignment_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.att_shift_assignments`)
        .onDelete('CASCADE');
      table
        .uuid('target_employee_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.hr_employees`)
        .onDelete('RESTRICT');
      /*
       * Optional: the colleague's shift the requester takes in exchange.
       */
      table
        .uuid('target_assignment_id')
        .nullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.att_shift_assignments`)
        .onDelete('CASCADE');
      table.string('reason', 500).nullable();
      table
        .string('status', 30)
        .notNullable()
        .defaultTo('pending_target_approval');
      table.timestamp('expires_at', { useTz: true }).notNullable();
      table.timestamp('target_decided_at', { useTz: true }).nullable();
      table.uuid('manager_decided_by').nullable();
      table.timestamp('manager_decided_at', { useTz: true }).nullable();
      table.string('rejection_reason', 500).nullable();
      table.uuid('rejected_by').nullable();
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.index(['branch_id', 'status'], 'idx_hr_shift_swaps_branch');
      table.index(
        ['target_employee_id', 'status'],
        'idx_hr_shift_swaps_target',
      );
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_shift_swap_requests
    ADD CONSTRAINT chk_hr_shift_swaps_status CHECK (status IN
      ('pending_target_approval', 'pending_manager_approval', 'approved', 'rejected', 'cancelled', 'expired')),
    ADD CONSTRAINT chk_hr_shift_swaps_people CHECK (requester_employee_id <> target_employee_id)
  `);

  /*
   * One open request per shift.
   */
  await knex.raw(`
    CREATE UNIQUE INDEX uq_hr_shift_swaps_open
    ON ${APP_SCHEMA}.hr_shift_swap_requests (requester_assignment_id)
    WHERE status IN ('pending_target_approval', 'pending_manager_approval')
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('hr_review_criteria', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.string('name', 150).notNullable();
      table.string('description', 500).nullable();
      table.decimal('weight', 6, 2).notNullable().defaultTo(1);
      table.boolean('is_active').notNullable().defaultTo(true);
      table.integer('sort_order').notNullable().defaultTo(0);
      table.uuid('created_by').nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_review_criteria
    ADD CONSTRAINT chk_hr_review_criteria_weight CHECK (weight > 0)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('hr_performance_reviews', (table) => {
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
      table.date('period_from').notNullable();
      table.date('period_to').notNullable();
      table.string('status', 20).notNullable().defaultTo('draft');
      /*
       * Weighted average of the scores (1–5).
       */
      table.decimal('overall_score', 5, 2).nullable();
      table.text('strengths').nullable();
      table.text('improvements').nullable();
      table.text('reviewer_comment').nullable();
      table.text('employee_comment').nullable();
      table.uuid('reviewer_user_id').notNullable();
      table.timestamp('submitted_at', { useTz: true }).nullable();
      table.timestamp('acknowledged_at', { useTz: true }).nullable();
      table
        .timestamp('created_at', { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).nullable();
      table.index(['employee_id', 'period_to'], 'idx_hr_reviews_employee');
      table.index(['branch_id', 'status'], 'idx_hr_reviews_branch');
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_performance_reviews
    ADD CONSTRAINT chk_hr_reviews_status CHECK (status IN ('draft', 'submitted', 'acknowledged')),
    ADD CONSTRAINT chk_hr_reviews_period CHECK (period_to >= period_from)
  `);

  await knex.schema
    .withSchema(APP_SCHEMA)
    .createTable('hr_performance_review_scores', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table
        .uuid('review_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.hr_performance_reviews`)
        .onDelete('CASCADE');
      table
        .uuid('criterion_id')
        .notNullable()
        .references('id')
        .inTable(`${APP_SCHEMA}.hr_review_criteria`)
        .onDelete('RESTRICT');
      table.string('criterion_name', 150).notNullable();
      table.decimal('weight', 6, 2).notNullable();
      table.smallint('score').notNullable();
      table.string('comment', 500).nullable();
      table.unique(['review_id', 'criterion_id'], {
        indexName: 'uq_hr_review_scores',
      });
    });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.hr_performance_review_scores
    ADD CONSTRAINT chk_hr_review_scores_score CHECK (score BETWEEN 1 AND 5)
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('hr_performance_review_scores');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('hr_performance_reviews');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('hr_review_criteria');
  await knex.schema
    .withSchema(APP_SCHEMA)
    .dropTableIfExists('hr_shift_swap_requests');
}
