import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { APP } from '../sales.constants';

import { conflict, unprocessable } from './sal-errors';

const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

export interface StoredKey {
  request_hash: string;
  response: unknown;
}

/*
 * Idempotency-Key on every financial POST: the same key with the same body
 * returns the first result; the same key with another body is refused. A
 * failed request frees its key so it can be retried.
 */
@Injectable()
export class SalIdempotencyService {
  constructor(private readonly databaseService: DatabaseService) {}

  async run<T>(
    key: string,
    scope: string,
    userId: string,
    body: unknown,
    action: () => Promise<T>,
  ): Promise<T> {
    const db = this.databaseService.getConnection();
    const hash = sha256(`${userId}|${scope}|${key}`);
    const fingerprint = sha256(JSON.stringify(body ?? null));
    const inserted = await db('sal_idempotency_keys')
      .withSchema(APP)
      .insert({
        key_hash: hash,
        scope,
        request_hash: fingerprint,
        created_by: userId,
      })
      .onConflict('key_hash')
      .ignore()
      .returning<{ key_hash: string }[]>('key_hash');

    if (inserted.length === 0) {
      const existing = await db('sal_idempotency_keys')
        .withSchema(APP)
        .where({ key_hash: hash })
        .select<StoredKey[]>('request_hash', 'response')
        .first();

      if (existing && existing.request_hash !== fingerprint) {
        throw unprocessable(
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was already used with a different request.',
        );
      }

      if (existing && existing.response !== null) {
        return existing.response as T;
      }

      throw conflict(
        'IDEMPOTENCY_IN_PROGRESS',
        'A request with this Idempotency-Key is still being processed.',
      );
    }

    try {
      const result = await action();

      await db('sal_idempotency_keys')
        .withSchema(APP)
        .where({ key_hash: hash })
        .update({ response: JSON.stringify(result) });

      return result;
    } catch (error) {
      await db('sal_idempotency_keys')
        .withSchema(APP)
        .where({ key_hash: hash })
        .delete();

      throw error;
    }
  }

  /* keys are kept 24 hours (SRS section 4) */
  async prune(): Promise<void> {
    await this.databaseService
      .getConnection()('sal_idempotency_keys')
      .withSchema(APP)
      .where('created_at', '<', new Date(Date.now() - 24 * 3_600_000))
      .delete();
  }
}
