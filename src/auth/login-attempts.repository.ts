import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../database/database.service';

export type AuthenticationFactor = 'password' | 'mfa';

export interface CreateLoginAttemptRecord {
  user_id: string | null;
  identifier: string;
  succeeded: boolean;
  counts_toward_lockout: boolean;

  factor?: AuthenticationFactor;

  ip_address: string | null;
  device_id: string | null;
  attempted_at?: Date;
}

@Injectable()
export class LoginAttemptsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  async create(
    record: CreateLoginAttemptRecord,
    trx?: Knex.Transaction,
  ): Promise<void> {
    const knex = trx ?? this.databaseService.getConnection();

    await knex('sec_login_attempts')
      .withSchema('app')
      .insert({
        user_id: record.user_id,
        identifier: record.identifier,
        succeeded: record.succeeded,
        counts_toward_lockout: record.counts_toward_lockout,

        factor: record.factor ?? 'password',

        ip_address: record.ip_address,
        device_id: record.device_id,
        attempted_at: record.attempted_at ?? new Date(),
      });
  }

  async findLastSuccessfulAttemptAtByUser(
    userId: string,
    trx?: Knex.Transaction,
    factor: AuthenticationFactor = 'password',
  ): Promise<Date | null> {
    const knex = trx ?? this.databaseService.getConnection();

    const result = await knex('sec_login_attempts')
      .withSchema('app')
      .select('attempted_at')
      .where({
        user_id: userId,
        succeeded: true,
        factor,
      })
      .orderBy('attempted_at', 'desc')
      .first<{ attempted_at: Date }>();

    return result?.attempted_at ?? null;
  }

  async countRecentFailedAttemptsByUser(
    userId: string,
    since: Date,
    trx?: Knex.Transaction,
    factor: AuthenticationFactor = 'password',
  ): Promise<number> {
    const knex = trx ?? this.databaseService.getConnection();

    const result = await knex('sec_login_attempts')
      .withSchema('app')
      .where({
        user_id: userId,
        succeeded: false,
        counts_toward_lockout: true,
        factor,
      })
      .andWhere('attempted_at', '>=', since)
      .count<{ count: string }[]>('* as count')
      .first();

    return Number(result?.count ?? 0);
  }
}
