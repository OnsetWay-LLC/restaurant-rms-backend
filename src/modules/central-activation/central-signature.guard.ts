import { Injectable, NotFoundException } from '@nestjs/common';
import type {
  CanActivate,
  ExecutionContext,
  RawBodyRequest,
} from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import type { Request } from 'express';

import { CentralActivationConfig } from './central-activation.config';
import { CentralActivationRepository } from './central-activation.repository';
import { problem } from './central-problem';

export const MAX_SKEW_SECONDS = 300;

function header(req: Request, name: string): string {
  const value = req.headers[name];

  if (Array.isArray(value)) return value[0] ?? '';

  return value ?? '';
}

/*
 * Authenticates a call from Central (HMAC-SHA256, internal-api.openapi.yaml,
 * "Request signing"):
 *
 *   string to sign = METHOD \n PATH_WITH_QUERY \n TIMESTAMP \n NONCE \n sha256(raw body)
 *   X-OW-Signature = base64(hmac_sha256(secret, string to sign))
 *
 * Rejected: unknown key, |now - timestamp| > 300 s, signature mismatch, and a
 * nonce that was already used. Every rejection is 401 signature_invalid.
 * With ACTIVATION_MODE=local the internal routes do not exist (404).
 */
@Injectable()
export class CentralSignatureGuard implements CanActivate {
  constructor(
    private readonly config: CentralActivationConfig,
    private readonly repository: CentralActivationRepository,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.config.enabled) {
      throw new NotFoundException();
    }

    const req = context.switchToHttp().getRequest<RawBodyRequest<Request>>();

    const keyId = header(req, 'x-ow-key-id');
    const timestamp = header(req, 'x-ow-timestamp');
    const nonce = header(req, 'x-ow-nonce');
    const signature = header(req, 'x-ow-signature');

    if (!keyId || !timestamp || !nonce || !signature || nonce.length > 64) {
      throw this.reject('Missing signature headers.');
    }

    const secret = this.config.inSecret;

    if (!secret || keyId !== this.config.inKeyId) {
      throw this.reject('Unknown key.');
    }

    const nowSeconds = Math.floor(Date.now() / 1000);

    if (
      !/^\d{1,12}$/.test(timestamp) ||
      Math.abs(nowSeconds - Number(timestamp)) > MAX_SKEW_SECONDS
    ) {
      throw this.reject('Stale or invalid timestamp.');
    }

    const body = req.rawBody ?? Buffer.alloc(0);
    const bodyHash = createHash('sha256').update(body).digest('hex');

    /*
     * originalUrl keeps the global prefix and the raw query string, exactly
     * what Central signed (path of the URL it called + "?" + query).
     */
    const stringToSign = [
      req.method.toUpperCase(),
      req.originalUrl,
      timestamp,
      nonce,
      bodyHash,
    ].join('\n');

    const expected = createHmac('sha256', secret).update(stringToSign).digest();
    const given = Buffer.from(signature, 'base64');

    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw this.reject('Signature mismatch.');
    }

    /* Only a correctly signed call may consume a nonce. */
    const fresh = await this.repository.registerNonce(
      keyId,
      nonce,
      new Date(Date.now() + 2 * MAX_SKEW_SECONDS * 1000),
    );

    if (!fresh) {
      throw this.reject('Nonce already used.');
    }

    if (Math.random() < 0.02) {
      void this.repository.purgeExpiredNonces().catch(() => undefined);
    }

    return true;
  }

  private reject(detail: string) {
    return problem(401, 'signature_invalid', detail);
  }
}
