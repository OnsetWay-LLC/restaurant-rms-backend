import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import knex, { Knex } from 'knex';
import { types } from 'pg';
import { KNEX_CONNECTION } from './database.constants';
import { DatabaseService } from './database.service';

/*
 * PostgreSQL DATE (no time, no timezone) must stay a plain
 * 'YYYY-MM-DD' string. By default pg turns it into a JS Date at
 * local midnight, which JSON-serialises in UTC and shifts the day
 * back (Asia/Amman: 2026-09-15 -> "2026-09-14T21:00:00.000Z").
 * Affects DATE columns only (hire_date, date_of_birth, ...);
 * timestamptz columns are unchanged.
 */
types.setTypeParser(types.builtins.DATE, (value: string) => value);

@Module({
  providers: [
    {
      provide: KNEX_CONNECTION,
      inject: [ConfigService],

      useFactory: (configService: ConfigService): Knex => {
        return knex({
          client: 'pg',

          connection: {
            host: configService.getOrThrow<string>('DB_HOST'),
            port: Number(configService.getOrThrow<string>('DB_PORT')),
            database: configService.getOrThrow<string>('DB_NAME'),
            user: configService.getOrThrow<string>('DB_USER'),
            password: configService.getOrThrow<string>('DB_PASSWORD'),
          },

          searchPath: [configService.getOrThrow<string>('DB_SCHEMA')],
        });
      },
    },

    DatabaseService,
  ],

  exports: [KNEX_CONNECTION, DatabaseService],
})
export class DatabaseModule {}
