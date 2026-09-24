import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../database/database.service';

import type { AuthSessionRecord, CreateAuthSessionRecord } from './auth.types';

@Injectable()
export class AuthSessionsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  async create(
    record: CreateAuthSessionRecord,
    trx?: Knex.Transaction,
  ): Promise<AuthSessionRecord> {
    const knex = trx ?? this.databaseService.getConnection();

    const [session] = await knex<AuthSessionRecord>('sec_sessions')
      .withSchema('app')
      .insert({
        id: record.id,

        user_id: record.user_id,

        device_id: record.device_id,

        refresh_token_hash: record.refresh_token_hash,

        expires_at: record.expires_at,

        ip_address: record.ip_address,

        /*
         * null:
         * Session لم تمر بـMFA.
         *
         * Date:
         * Session تم إنشاؤها بعد
         * نجاح MFA.
         */
        mfa_satisfied_at: record.mfa_satisfied_at ?? null,
      })
      .returning('*');

    return session;
  }

  findById(
    sessionId: string,
    trx?: Knex.Transaction,
  ): Promise<AuthSessionRecord | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<AuthSessionRecord>('sec_sessions')
      .withSchema('app')
      .where({
        id: sessionId,
      })
      .first();
  }

  findByIdForUpdate(
    sessionId: string,
    trx: Knex.Transaction,
  ): Promise<AuthSessionRecord | undefined> {
    return trx<AuthSessionRecord>('sec_sessions')
      .withSchema('app')
      .where({
        id: sessionId,
      })
      .forUpdate()
      .first();
  }

  async updateRefreshTokenHash(
    sessionId: string,
    refreshTokenHash: string,
    trx: Knex.Transaction,
  ): Promise<void> {
    await trx<AuthSessionRecord>('sec_sessions')
      .withSchema('app')
      .where({
        id: sessionId,
      })
      .update({
        refresh_token_hash: refreshTokenHash,

        last_active_at: new Date(),
      });
  }

  async revoke(
    sessionId: string,
    revokedBy: string,
    trx?: Knex.Transaction,
  ): Promise<void> {
    const knex = trx ?? this.databaseService.getConnection();

    await knex<AuthSessionRecord>('sec_sessions')
      .withSchema('app')
      .where({
        id: sessionId,
      })
      .whereNull('revoked_at')
      .update({
        revoked_at: new Date(),

        revoked_by: revokedBy,
      });
  }

  async revokeAllByUser(
    userId: string,
    revokedBy: string,
    trx?: Knex.Transaction,
  ): Promise<void> {
    const knex = trx ?? this.databaseService.getConnection();

    await knex<AuthSessionRecord>('sec_sessions')
      .withSchema('app')
      .where({
        user_id: userId,
      })
      .whereNull('revoked_at')
      .update({
        revoked_at: new Date(),

        revoked_by: revokedBy,
      });
  }

  async touch(sessionId: string, trx?: Knex.Transaction): Promise<void> {
    const knex = trx ?? this.databaseService.getConnection();

    await knex<AuthSessionRecord>('sec_sessions')
      .withSchema('app')
      .where({
        id: sessionId,
      })
      .whereNull('revoked_at')
      .update({
        last_active_at: new Date(),
      });
  }
}
