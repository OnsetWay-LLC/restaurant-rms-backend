import { createHash } from 'node:crypto';

import {
  ConflictException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';

const APP = 'app';

const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

interface StoredKey {
  request_hash: string;
  response: unknown;
}

/*
 * Idempotency-Key for POS writes (FR-POS-019 / FR-SES): the same key with
 * the same body returns the first result; the same key with another body is
 * rejected. A failed request frees its key so it can be retried.
 */
@Injectable()
export class PosIdempotencyService {
  constructor(private readonly databaseService: DatabaseService) {}

  async run<T>(
    key: string | undefined,
    scope: string,
    userId: string,
    body: unknown,
    action: () => Promise<T>,
  ): Promise<T> {
    if (!key) return action();

    const trimmed = key.trim();

    if (trimmed.length < 8 || trimmed.length > 100) {
      throw new UnprocessableEntityException({
        code: 'IDEMPOTENCY_KEY_INVALID',
        message: 'Idempotency-Key must be 8 to 100 characters (use a UUID).',
      });
    }

    const db = this.databaseService.getConnection();
    const hash = sha256(`${userId}|${scope}|${trimmed}`);
    const fingerprint = sha256(JSON.stringify(body ?? null));

    const inserted = await db('pos_idempotency_keys')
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
      const existing = await db('pos_idempotency_keys')
        .withSchema(APP)
        .where({ key_hash: hash })
        .select<StoredKey[]>('request_hash', 'response')
        .first();

      if (existing && existing.request_hash !== fingerprint) {
        throw new UnprocessableEntityException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message:
            'This Idempotency-Key was already used with a different request.',
        });
      }

      if (
        existing &&
        existing.response !== null &&
        existing.response !== undefined
      ) {
        return existing.response as T;
      }

      throw new ConflictException({
        code: 'IDEMPOTENCY_IN_PROGRESS',
        message:
          'A request with this Idempotency-Key is still being processed.',
      });
    }

    try {
      const result = await action();

      await db('pos_idempotency_keys')
        .withSchema(APP)
        .where({ key_hash: hash })
        .update({ response: JSON.stringify(result) });

      return result;
    } catch (error) {
      await db('pos_idempotency_keys')
        .withSchema(APP)
        .where({ key_hash: hash })
        .delete();

      throw error;
    }
  }
}
