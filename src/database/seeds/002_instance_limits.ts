import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface RestaurantRow {
  id: string;
}

interface ExistingLimitsRow {
  id: string;
  restaurant_profile_id: string;
}

export async function seed(knex: Knex): Promise<void> {
  const restaurant = await knex<RestaurantRow>('restaurant_profile')
    .withSchema(APP_SCHEMA)
    .select('id')
    .first();

  if (!restaurant) {
    throw new Error(
      'Cannot seed instance_limits: restaurant_profile is missing',
    );
  }

  const existingLimits = await knex<ExistingLimitsRow>('instance_limits')
    .withSchema(APP_SCHEMA)
    .where({
      restaurant_profile_id: restaurant.id,
    })
    .select('id')
    .first();

  if (existingLimits) {
    return;
  }

  await knex('instance_limits').withSchema(APP_SCHEMA).insert({
    restaurant_profile_id: restaurant.id,

    // Development test values only.
    // Production values come from Activation.
    users_limit: 25,
    branches_limit: 5,
    warehouses_limit: 10,

    last_synced_at: new Date(),
  });
}
