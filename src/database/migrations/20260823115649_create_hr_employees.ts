import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'hr_employees';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('branch_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.branches`)
      .onDelete('RESTRICT');

    table.string('employee_code', 30).notNullable().unique();

    table.string('full_name', 200).notNullable();

    table.string('national_id', 50).notNullable().unique();

    table.date('date_of_birth').nullable();

    table.string('gender', 10).nullable();

    table.string('nationality', 50).nullable();

    table.date('hire_date').notNullable();

    table.date('termination_date').nullable();

    table.string('employment_status', 20).notNullable().defaultTo('active');

    table
      .uuid('position_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.hr_positions`)
      .onDelete('RESTRICT');

    table.string('attendance_method', 20).nullable();

    table.boolean('social_security_enrolled').notNullable().defaultTo(true);

    table.string('bank_name', 100).nullable();

    table.string('bank_iban', 50).nullable();

    table.decimal('base_salary', 18, 4).notNullable().defaultTo(0);

    table.string('currency_code', 3).notNullable();

    table.text('photo_url').nullable();

    /*
     * Audit references.
     * sec_users لم يتم إنشاؤه بعد،
     * لذلك نخزن UUID الآن بدون Foreign Key.
     */
    table.uuid('created_by').nullable();

    table.uuid('updated_by').nullable();

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp('updated_at', { useTz: true }).nullable();

    table.index(
      ['branch_id', 'employment_status'],
      'idx_hr_employees_branch_status',
    );
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_hr_employees_status
    CHECK (
      employment_status IN (
        'active',
        'on_leave',
        'suspended',
        'terminated'
      )
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_hr_employees_attendance_method
    CHECK (
      attendance_method IS NULL
      OR attendance_method IN (
        'biometric',
        'pin',
        'geofenced_mobile'
      )
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}
