import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'restaurant_profile';

interface ExistingRestaurant {
  id: string;
}

export async function seed(knex: Knex): Promise<void> {
  const existingRestaurant = await knex<ExistingRestaurant>(TABLE_NAME)
    .withSchema(APP_SCHEMA)
    .select('id')
    .first();

  if (existingRestaurant) {
    return;
  }

  await knex.withSchema(APP_SCHEMA).from(TABLE_NAME).insert({
    name: 'Onset Restaurant Demo',
    legal_name: 'Onset Restaurant Demo',
    email: 'restaurant@example.com',
    phone: null,
    commercial_registration_number: null,
    tax_number: null,
    country_code: 'JO',
    currency_code: 'JOD',
    timezone: 'Asia/Amman',
  });
}
