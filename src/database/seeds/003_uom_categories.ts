import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface UomCategorySeed {
  code: string;
  name: string;
  dimension: string;
  is_system_defined: boolean;
  is_active: boolean;
}

export async function seed(knex: Knex): Promise<void> {
  const categories: UomCategorySeed[] = [
    {
      code: 'WEIGHT',
      name: 'Weight',
      dimension: 'weight',
      is_system_defined: true,
      is_active: true,
    },
    {
      code: 'VOLUME',
      name: 'Volume',
      dimension: 'volume',
      is_system_defined: true,
      is_active: true,
    },
    {
      code: 'COUNT',
      name: 'Count',
      dimension: 'count',
      is_system_defined: true,
      is_active: true,
    },
  ];

  await knex('uom_categories')
    .withSchema(APP_SCHEMA)
    .insert(categories)
    .onConflict('code')
    .merge({
      name: knex.raw('EXCLUDED.name'),
      dimension: knex.raw('EXCLUDED.dimension'),
      is_system_defined: knex.raw('EXCLUDED.is_system_defined'),
      is_active: knex.raw('EXCLUDED.is_active'),
      updated_at: knex.fn.now(),
    });
}
