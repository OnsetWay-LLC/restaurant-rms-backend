import { Injectable } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { createHash } from 'crypto';
import type { Request } from 'express';

import { CentralActivationRepository } from './central-activation.repository';
import { problem } from './central-problem';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface IdempotentResult {
  status: number;
  body: unknown;
  replayed: boolean;
}

/*
 * Every mutating Central call carries Idempotency-Key (uuid):
 *   same key + same body  -> the stored response is replayed
 *   same key + other body -> 409 idempotency_conflict
 * A failed handler releases the key so the caller can retry.
 */
@Injectable()
export class CentralIdempotencyService {
  constructor(private readonly repository: CentralActivationRepository) {}

  keyOf(req: Request): string {
    const raw = req.headers['idempotency-key'];
    const key = (Array.isArray(raw) ? raw[0] : raw) ?? '';

    if (!UUID.test(key)) {
      throw problem(
        422,
        'validation_failed',
        'Idempotency-Key header (uuid) is required.',
        { 'Idempotency-Key': ['must be a uuid'] },
      );
    }

    return key.toLowerCase();
  }

  async run(
    req: RawBodyRequest<Request>,
    handler: () => Promise<{ status: number; body: unknown }>,
  ): Promise<IdempotentResult> {
    const key = this.keyOf(req);
    const hash = createHash('sha256')
      .update(req.rawBody ?? Buffer.alloc(0))
      .digest('hex');

    const claimed = await this.repository.claimRequest(
      key,
      req.method.toUpperCase(),
      req.originalUrl,
      hash,
    );

    if (!claimed) {
      const stored = await this.repository.findRequest(key);

      if (!stored || stored.body_sha256.trim() !== hash) {
        throw problem(
          409,
          'idempotency_conflict',
          'This Idempotency-Key was used with a different request.',
        );
      }

      if (stored.status_code === null) {
        throw problem(
          409,
          'idempotency_conflict',
          'A request with this Idempotency-Key is still running.',
        );
      }

      return {
        status: stored.status_code,
        body: stored.response,
        replayed: true,
      };
    }

    try {
      const result = await handler();

      await this.repository.finishRequest(key, result.status, result.body);

      return { ...result, replayed: false };
    } catch (error) {
      await this.repository.discardRequest(key);

      throw error;
    }
  }
}
