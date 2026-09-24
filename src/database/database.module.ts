import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import knex, { Knex } from 'knex';
import { KNEX_CONNECTION } from './database.constants';
import { DatabaseService } from './database.service';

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
