import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'org_departments';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('branch_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.branches`)
      .onDelete('RESTRICT');

    table.string('name', 150).notNullable();

    table
      .uuid('parent_department_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.${TABLE_NAME}`)
      .onDelete('RESTRICT');

    /*
     * موجود في الـRequirements.
     * حالياً UUID فقط بدون Foreign Key
     * لأن hr_employees لم يتم إنشاؤه بعد.
     * سنضيف الـFK بعد إنشاء hr_employees.
     */
    table.uuid('manager_employee_id').nullable();

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp('updated_at', { useTz: true }).nullable();

    table.index(['branch_id'], 'idx_org_departments_branch');

    table.index(['parent_department_id'], 'idx_org_departments_parent');

    table.index(['manager_employee_id'], 'idx_org_departments_manager');
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_org_departments_not_own_parent
    CHECK (
      parent_department_id IS NULL
      OR parent_department_id <> id
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}
