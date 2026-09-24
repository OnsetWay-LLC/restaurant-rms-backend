import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../database/database.service';

export type MfaMethod = 'totp' | 'sms';

export interface MfaEnrollmentRecord {
  id: string;

  user_id: string;

  method: MfaMethod;

  secret_encrypted: string | null;

  verified_at: Date | null;

  created_at: Date;

  updated_at: Date | null;
}

@Injectable()
export class MfaRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  findByUserAndMethod(
    userId: string,
    method: MfaMethod,
    trx?: Knex.Transaction,
  ): Promise<MfaEnrollmentRecord | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<MfaEnrollmentRecord>('sec_mfa_enrollments')
      .withSchema('app')
      .where({
        user_id: userId,
        method,
      })
      .first();
  }

  findVerifiedTotpByUser(
    userId: string,
    trx?: Knex.Transaction,
  ): Promise<MfaEnrollmentRecord | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<MfaEnrollmentRecord>('sec_mfa_enrollments')
      .withSchema('app')
      .where({
        user_id: userId,
        method: 'totp',
      })
      .whereNotNull('verified_at')
      .first();
  }

  async createPendingTotp(
    userId: string,
    encryptedSecret: string,
    trx?: Knex.Transaction,
  ): Promise<MfaEnrollmentRecord> {
    const knex = trx ?? this.databaseService.getConnection();

    const [enrollment] = await knex<MfaEnrollmentRecord>('sec_mfa_enrollments')
      .withSchema('app')
      .insert({
        user_id: userId,

        method: 'totp',

        secret_encrypted: encryptedSecret,

        verified_at: null,
      })
      .returning('*');

    return enrollment;
  }

  async updatePendingTotpSecret(
    enrollmentId: string,
    encryptedSecret: string,
    trx?: Knex.Transaction,
  ): Promise<MfaEnrollmentRecord> {
    const knex = trx ?? this.databaseService.getConnection();

    const [enrollment] = await knex<MfaEnrollmentRecord>('sec_mfa_enrollments')
      .withSchema('app')
      .where({
        id: enrollmentId,
        method: 'totp',
      })
      .whereNull('verified_at')
      .update({
        secret_encrypted: encryptedSecret,

        updated_at: new Date(),
      })
      .returning('*');

    return enrollment;
  }

  async markTotpVerified(
    enrollmentId: string,
    trx?: Knex.Transaction,
  ): Promise<void> {
    const knex = trx ?? this.databaseService.getConnection();

    await knex<MfaEnrollmentRecord>('sec_mfa_enrollments')
      .withSchema('app')
      .where({
        id: enrollmentId,
        method: 'totp',
      })
      .whereNull('verified_at')
      .update({
        verified_at: new Date(),

        updated_at: new Date(),
      });
  }
}
