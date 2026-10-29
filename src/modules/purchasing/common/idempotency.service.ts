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

/*
 * Pure: the key under which a request is remembered (per user and
 * scope, so two users can send the same header value).
 */
export function idempotencyHash(
  userId: string,
  scope: string,
  key: string,
): string {
  return sha256(`${userId}|${scope}|${key}`);
}

export function requestFingerprint(body: unknown): string {
  return sha256(JSON.stringify(body ?? null));
}

/*
 * FR-PUR-014 — Idempotency-Key on payments. The same key with the same
 * body returns the first result instead of paying twice; the same key
 * with a different body is rejected.
 */
@Injectable()
export class IdempotencyService {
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
    const hash = idempotencyHash(userId, scope, trimmed);
    const fingerprint = requestFingerprint(body);
    const inserted = await db('pur_idempotency_keys')
      .withSchema(APP)
      .insert({
        key_hash: hash,
        scope,
        request_hash: fingerprint,
        created_by: userId,
      })
      .onConflict('key_hash')
      .ignore()
      .returning('key_hash');

    if (inserted.length === 0) {
      const existing = (await db('pur_idempotency_keys')
        .withSchema(APP)
        .where({ key_hash: hash })
        .first()) as { request_hash: string; response: T | null } | undefined;

      if (existing && existing.request_hash !== fingerprint) {
        throw new UnprocessableEntityException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message:
            'This Idempotency-Key was already used with a different request.',
        });
      }

      if (existing?.response !== null && existing?.response !== undefined) {
        return existing.response;
      }

      throw new ConflictException({
        code: 'IDEMPOTENCY_IN_PROGRESS',
        message:
          'A request with this Idempotency-Key is still being processed.',
      });
    }

    try {
      const result = await action();

      await db('pur_idempotency_keys')
        .withSchema(APP)
        .where({ key_hash: hash })
        .update({ response: JSON.stringify(result) });

      return result;
    } catch (error) {
      /* a failed request may be retried with the same key */
      await db('pur_idempotency_keys')
        .withSchema(APP)
        .where({ key_hash: hash })
        .delete();

      throw error;
    }
  }
}
