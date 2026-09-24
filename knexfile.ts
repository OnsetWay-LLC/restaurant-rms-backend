import 'dotenv/config';
import type { Knex } from 'knex';

const config: Knex.Config = {
  client: 'pg',

  connection: {
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    database: process.env.DB_NAME,
    user: process.env.DB_MIGRATION_USER,
    password: process.env.DB_MIGRATION_PASSWORD,
  },

  searchPath: [process.env.DB_SCHEMA ?? 'app'],

  migrations: {
    directory: './src/database/migrations',
    extension: 'ts',
    loadExtensions: ['.ts'],
    tableName: 'knex_migrations',
    schemaName: 'infra',
  },
  seeds: {
    directory: './src/database/seeds',
    extension: 'ts',
  },
};

export default config;
