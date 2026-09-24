import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'branches';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).createTable(TABLE_NAME, (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));

    table
      .uuid('restaurant_profile_id')
      .notNullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.restaurant_profile`)
      .onDelete('RESTRICT');

    table
      .uuid('parent_branch_id')
      .nullable()
      .references('id')
      .inTable(`${APP_SCHEMA}.${TABLE_NAME}`)
      .onDelete('RESTRICT');

    table.specificType('hierarchy_path', 'public.ltree').notNullable();

    table.integer('level_no').notNullable().defaultTo(0);

    table.string('code', 30).notNullable();

    table.string('name', 150).notNullable();

    table.string('contract_type', 30).notNullable();

    table.boolean('is_head_office').notNullable().defaultTo(false);

    table.string('currency_code', 3).notNullable();

    table.string('timezone_code', 50).notNullable();

    table.string('country_code', 2).notNullable();

    table.string('status', 20).notNullable().defaultTo('active');

    table
      .timestamp('created_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table
      .timestamp('updated_at', { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.unique(
      ['restaurant_profile_id', 'code'],
      'uq_branches_restaurant_code',
    );
  });

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_branches_status
    CHECK (status IN ('active', 'inactive'))
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_branches_contract_type
    CHECK (
      contract_type IN (
        'company_owned',
        'franchise',
        'managed_third_party'
      )
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_branches_level_no
    CHECK (level_no >= 0)
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_branches_not_own_parent
    CHECK (
      parent_branch_id IS NULL
      OR parent_branch_id <> id
    )
  `);

  await knex.raw(`
    ALTER TABLE ${APP_SCHEMA}.${TABLE_NAME}
    ADD CONSTRAINT chk_branches_head_office_no_parent
    CHECK (
      is_head_office = false
      OR parent_branch_id IS NULL
    )
  `);

  await knex.raw(`
    CREATE UNIQUE INDEX idx_branches_one_head_office
    ON ${APP_SCHEMA}.${TABLE_NAME} (restaurant_profile_id)
    WHERE is_head_office = true
  `);

  await knex.raw(`
    CREATE INDEX idx_branches_parent
    ON ${APP_SCHEMA}.${TABLE_NAME} (parent_branch_id)
  `);

  await knex.raw(`
    CREATE INDEX idx_branches_hierarchy_path
    ON ${APP_SCHEMA}.${TABLE_NAME}
    USING GIST (hierarchy_path)
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(APP_SCHEMA).dropTableIfExists(TABLE_NAME);
}
