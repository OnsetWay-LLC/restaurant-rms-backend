import { createHash } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  UnprocessableEntityException,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';

const APP = 'app';
const PURGE_EVERY_MS = 60 * 60 * 1000;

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

/* stable JSON: object keys sorted, so key order never changes the hash */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';

  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const parts = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);

    return `{${parts.join(',')}}`;
  }

  return JSON.stringify(value);
}

export function requestFingerprint(body: unknown): string {
  return sha256(canonicalJson(body ?? null));
}

export interface IdempotentOutcome<T> {
  result: T;
  /* true when the stored first answer was returned and nothing ran */
  replayed: boolean;
}

interface StoredKey {
  request_hash: string;
  response: unknown;
  completed_at: Date | null;
  http_status: number | null;
}

/*
 * FR-PUR-014 - Idempotency-Key on payments (Z2_FIN, BREAKING).
 *  - same key + same body: the first answer again (header
 *    Idempotency-Replayed: true), nothing is posted twice;
 *  - same key + different body: 409 IDEMPOTENCY_KEY_REUSED (was 422);
 *  - same key while the first call is still running: 409
 *    IDEMPOTENCY_IN_PROGRESS (+ Retry-After);
 *  - a failed call frees the key, so it can be retried;
 *  - keys expire after 7 days and are purged hourly.
 */
@Injectable()
export class IdempotencyService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(IdempotencyService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly databaseService: DatabaseService) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;

    this.timer = setInterval(() => {
      void this.purgeExpired().catch((error: unknown) =>
        this.logger.error(`Idempotency purge failed: ${String(error)}`),
      );
    }, PURGE_EVERY_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async purgeExpired(): Promise<number> {
    return this.databaseService
      .getConnection()('pur_idempotency_keys')
      .withSchema(APP)
      .where('expires_at', '<', new Date())
      .delete();
  }

  /*
   * FR-PUR-014 - the key is mandatory on supplier payments: a missing key
   * is a 400, so a double click can never create two payments.
   */
  async runRequired<T>(
    key: string | undefined,
    scope: string,
    userId: string,
    body: unknown,
    action: () => Promise<T>,
  ): Promise<T> {
    return (await this.executeRequired(key, scope, userId, body, action))
      .result;
  }

  async executeRequired<T>(
    key: string | undefined,
    scope: string,
    userId: string,
    body: unknown,
    action: () => Promise<T>,
  ): Promise<IdempotentOutcome<T>> {
    if (!key || key.trim().length === 0) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'The Idempotency-Key header is required on supplier payments.',
      });
    }

    return this.execute(key, scope, userId, body, action);
  }

  async run<T>(
    key: string | undefined,
    scope: string,
    userId: string,
    body: unknown,
    action: () => Promise<T>,
  ): Promise<T> {
    return (await this.execute(key, scope, userId, body, action)).result;
  }

  /* optional key: without it the action just runs */
  async execute<T>(
    key: string | undefined,
    scope: string,
    userId: string,
    body: unknown,
    action: () => Promise<T>,
  ): Promise<IdempotentOutcome<T>> {
    if (!key) return { result: await action(), replayed: false };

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
    /* an expired row is the same as no row */
    await db('pur_idempotency_keys')
      .withSchema(APP)
      .where({ key_hash: hash })
      .andWhere('expires_at', '<', new Date())
      .delete();

    const inserted = await db('pur_idempotency_keys')
      .withSchema(APP)
      .insert({
        key_hash: hash,
        scope,
        request_hash: fingerprint,
        created_by: userId,
        started_at: new Date(),
      })
      .onConflict('key_hash')
      .ignore()
      .returning('key_hash');

    if (inserted.length === 0) {
      const existing = (await db('pur_idempotency_keys')
        .withSchema(APP)
        .where({ key_hash: hash })
        .first()) as StoredKey | undefined;

      if (existing && existing.request_hash !== fingerprint) {
        throw new ConflictException({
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
        return { result: existing.response as T, replayed: true };
      }

      throw new ConflictException({
        code: 'IDEMPOTENCY_IN_PROGRESS',
        message:
          'A request with this Idempotency-Key is still being processed.',
        retry_after_seconds: 2,
      });
    }

    try {
      const result = await action();

      await db('pur_idempotency_keys')
        .withSchema(APP)
        .where({ key_hash: hash })
        .update({
          response: JSON.stringify(result),
          http_status: 200,
          completed_at: new Date(),
        });

      return { result, replayed: false };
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
