import { Injectable } from '@nestjs/common';

import type { Knex } from 'knex';

import { DatabaseService } from '../database/database.service';

import type { AuthUserRecord } from './auth.types';

@Injectable()
export class AuthUsersRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  findByEmail(
    email: string,
    trx?: Knex.Transaction,
  ): Promise<AuthUserRecord | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<AuthUserRecord>('sec_users')
      .withSchema('app')
      .whereRaw('LOWER(email) = LOWER(?)', [email])
      .first();
  }

  findByEmailForUpdate(
    email: string,
    trx: Knex.Transaction,
  ): Promise<AuthUserRecord | undefined> {
    return trx<AuthUserRecord>('sec_users')
      .withSchema('app')
      .whereRaw('LOWER(email) = LOWER(?)', [email])
      .forUpdate()
      .first();
  }

  findById(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<AuthUserRecord | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<AuthUserRecord>('sec_users')
      .withSchema('app')
      .where({ id })
      .first();
  }

  findByIdForUpdate(
    id: string,
    trx: Knex.Transaction,
  ): Promise<AuthUserRecord | undefined> {
    return trx<AuthUserRecord>('sec_users')
      .withSchema('app')
      .where({ id })
      .forUpdate()
      .first();
  }

  async updateFailedLoginState(
    userId: string,
    failedLoginCount: number,
    lockedUntil: Date | null,
    trx: Knex.Transaction,
  ): Promise<void> {
    await trx<AuthUserRecord>('sec_users')
      .withSchema('app')
      .where({
        id: userId,
      })
      .update({
        failed_login_count: failedLoginCount,

        locked_until: lockedUntil,

        updated_at: new Date(),
      });
  }

  async markLoginSuccessful(
    userId: string,
    trx: Knex.Transaction,
  ): Promise<void> {
    await trx<AuthUserRecord>('sec_users')
      .withSchema('app')
      .where({
        id: userId,
      })
      .update({
        failed_login_count: 0,

        locked_until: null,

        last_login_at: new Date(),

        updated_at: new Date(),
      });
  }

  async markMfaEnabled(userId: string, trx: Knex.Transaction): Promise<void> {
    await trx<AuthUserRecord>('sec_users')
      .withSchema('app')
      .where({
        id: userId,
      })
      .update({
        mfa_enabled: true,

        updated_at: new Date(),
      });
  }

  async resetFailedLoginState(
    userId: string,
    trx: Knex.Transaction,
  ): Promise<void> {
    await trx<AuthUserRecord>('sec_users')
      .withSchema('app')
      .where({
        id: userId,
      })
      .update({
        failed_login_count: 0,

        locked_until: null,

        updated_at: new Date(),
      });
  }

  async updatePassword(
    userId: string,
    passwordHash: string,
    trx?: Knex.Transaction,
  ): Promise<void> {
    const db = trx ?? this.databaseService.getConnection();

    await db<AuthUserRecord>('sec_users')
      .withSchema('app')
      .where({
        id: userId,
      })
      .update({
        password_hash: passwordHash,

        password_changed_at: new Date(),

        must_change_password: false,

        failed_login_count: 0,

        locked_until: null,

        updated_at: new Date(),
      });
  }
}
