import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'hr_positions';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table.string('title', 150).notNullable();

    table
      .uuid('department_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.org_departments`)
      .onDelete('RESTRICT');

    table
      .uuid('reports_to_position_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.${TABLE_NAME}`)
      .onDelete('RESTRICT');

    table.smallint('grade_level').nullable();

    table.boolean('active').notNullable().defaultTo(true);

    /*
     * Audit fields موجودة من الآن.
     * حالياً UUID بدون Foreign Key
     * لأن sec_users لم يتم إنشاؤه بعد.
     */
    table.uuid('created_by').nullable();

    table.uuid('updated_by').nullable();

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp('updated_at', { useTz: true }).nullable();

    table.index(['department_id'], 'idx_hr_positions_department');

    table.index(['reports_to_position_id'], 'idx_hr_positions_reports_to');
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_hr_positions_not_own_parent
    CHECK (
      reports_to_position_id IS NULL
      OR reports_to_position_id <> id
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_hr_positions_grade_level
    CHECK (
      grade_level IS NULL
      OR grade_level >= 0
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}
