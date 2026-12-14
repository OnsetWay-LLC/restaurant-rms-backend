import { Injectable, Logger } from '@nestjs/common';
import { createHash, createHmac, randomUUID } from 'crypto';

import { CentralActivationConfig } from './central-activation.config';

export interface CentralResponse<T = unknown> {
  status: number;
  ok: boolean;
  body: T | null;
}

/*
 * Signed calls from RMS to Central (the "central" side of the contract).
 * String to sign: METHOD \n PATH_WITH_QUERY \n TIMESTAMP \n NONCE \n
 * sha256hex(body). The path is the one in the URL we call (it includes
 * /api/internal/v1 of Central), exactly as Central's own client signs.
 */
@Injectable()
export class CentralClient {
  private readonly logger = new Logger(CentralClient.name);

  constructor(private readonly config: CentralActivationConfig) {}

  get(path: string): Promise<CentralResponse> {
    return this.send('GET', path);
  }

  post<T = unknown>(
    path: string,
    body: unknown,
    idempotencyKey: string = randomUUID(),
  ): Promise<CentralResponse<T>> {
    return this.send<T>('POST', path, body, idempotencyKey);
  }

  async send<T = unknown>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<CentralResponse<T>> {
    if (!this.config.outboundReady) {
      throw new Error('Central URL or outbound keys are not configured.');
    }

    const url = `${this.config.centralUrl}${path}`;
    const parsed = new URL(url);
    const signedPath = `${parsed.pathname}${parsed.search}`;
    const raw = body === undefined ? '' : JSON.stringify(body);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = randomUUID();
    const bodyHash = createHash('sha256').update(raw).digest('hex');

    const signature = createHmac('sha256', this.config.outSecret)
      .update([method, signedPath, timestamp, nonce, bodyHash].join('\n'))
      .digest('base64');

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-OW-Key-Id': this.config.outKeyId,
      'X-OW-Timestamp': timestamp,
      'X-OW-Nonce': nonce,
      'X-OW-Signature': signature,
    };

    if (idempotencyKey) {
      headers['Idempotency-Key'] = idempotencyKey;
    }

    const response = await fetch(url, {
      method,
      headers,
      body: method === 'GET' ? undefined : raw,
      signal: AbortSignal.timeout(30_000),
    });

    const text = await response.text();
    let json: T | null = null;

    if (text) {
      try {
        json = JSON.parse(text) as T;
      } catch {
        this.logger.warn(`Central ${method} ${path}: non-JSON answer`);
      }
    }

    return { status: response.status, ok: response.ok, body: json };
  }
}
