import { Injectable, Logger } from '@nestjs/common';
import type { KeyObject } from 'crypto';

import { CentralActivationConfig } from './central-activation.config';
import { CentralActivationRepository } from './central-activation.repository';
import { publicKeyFromX } from './central-jws';

/*
 * Central's Ed25519 public keys, by kid. Order of lookup:
 *   1) memory  2) ACTIVATION_PUBLIC_KEYS (pinned)  3) the table
 *   4) GET {ACTIVATION_CENTRAL_URL}/keys (JWKS), which refills the table
 * A key Central no longer lists is marked retired and refused.
 */
@Injectable()
export class CentralKeysService {
  private readonly logger = new Logger(CentralKeysService.name);
  private readonly cache = new Map<string, KeyObject>();

  constructor(
    private readonly config: CentralActivationConfig,
    private readonly repository: CentralActivationRepository,
  ) {}

  async keyFor(kid: string): Promise<KeyObject | null> {
    const cached = this.cache.get(kid);

    if (cached) return cached;

    let x: string | undefined = this.pinned()[kid] ?? (await this.storedX(kid));

    if (!x) {
      await this.refreshFromCentral();
      x = await this.storedX(kid);
    }

    if (!x) return null;

    try {
      const key = publicKeyFromX(x);

      this.cache.set(kid, key);

      return key;
    } catch {
      return null;
    }
  }

  /* Reads Central's JWKS and replaces the cached keys. */
  async refreshFromCentral(): Promise<void> {
    const base = this.config.centralUrl;

    if (!base) return;

    try {
      const response = await fetch(`${base}/keys`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) {
        this.logger.warn(`Central /keys answered ${response.status}`);

        return;
      }

      const body: unknown = await response.json();
      const list =
        typeof body === 'object' &&
        body !== null &&
        Array.isArray((body as { keys?: unknown }).keys)
          ? (body as { keys: unknown[] }).keys
          : [];

      const keys: { kid: string; x: string; status: string }[] = [];

      for (const entry of list) {
        if (typeof entry !== 'object' || entry === null) continue;

        const e = entry as Record<string, unknown>;

        if (
          e.kty === 'OKP' &&
          e.crv === 'Ed25519' &&
          typeof e.x === 'string' &&
          typeof e.kid === 'string'
        ) {
          keys.push({
            kid: e.kid,
            x: e.x,
            status: e.status === 'retiring' ? 'retiring' : 'active',
          });
        }
      }

      if (keys.length > 0) {
        await this.repository.replaceSigningKeys(keys);
        this.cache.clear();
      }
    } catch (error) {
      this.logger.warn(
        `Could not read Central keys: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  private async storedX(kid: string): Promise<string | undefined> {
    const row = await this.repository.findSigningKey(kid);

    return row && row.status !== 'retired' ? row.public_key : undefined;
  }

  private pinned(): Record<string, string> {
    const raw = this.config.publicKeysRaw;

    if (!raw) return {};

    try {
      const parsed: unknown = JSON.parse(raw);

      if (typeof parsed !== 'object' || parsed === null) return {};

      const out: Record<string, string> = {};

      for (const [kid, value] of Object.entries(parsed)) {
        if (typeof value === 'string') out[kid] = value;
      }

      return out;
    } catch {
      this.logger.warn('ACTIVATION_PUBLIC_KEYS is not valid JSON; ignored.');

      return {};
    }
  }
}
