import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { CentralActivationConfig } from './central-activation.config';
import { CentralKeysService } from './central-keys.service';
import { JwsError, parseJws, verifyJws } from './central-jws';
import type { ParsedJws } from './central-jws';
import { CentralLicenseReader } from './central-license.reader';
import { CentralLicenseRepository } from './central-license.repository';
import { evaluateLicense } from './central-license-state';
import { parseLicensePayload } from './central-license.types';
import type { LicensePayload } from './central-license.types';
import { problem } from './central-problem';

export interface LicenseAck {
  license_id: string;
  version: number;
  state: string;
  enforcement_mode: 'enforce' | 'observe';
}

export const LICENSE_TYP = 'ow-license+jwt';

@Injectable()
export class CentralLicenseService {
  constructor(
    private readonly config: CentralActivationConfig,
    private readonly keys: CentralKeysService,
    private readonly repository: CentralLicenseRepository,
    private readonly reader: CentralLicenseReader,
  ) {}

  /*
   * PUT /tenants/{ref}/license. In order:
   *   signature -> this product and tenant -> version rule -> store + apply.
   * - older or equal version, another license_id  -> 409 license_stale
   * - the same license_id again (re-delivery)     -> acknowledged, no change
   * - bad signature / wrong product or tenant     -> 422 license_invalid
   */
  async receive(tenantRef: string, token: string): Promise<LicenseAck> {
    const payload = await this.verify(tenantRef, token);

    const ack = await this.repository.transaction(async (trx) => {
      await this.repository.lockState(trx);

      const latest = await this.repository.latestOf(trx, tenantRef);

      if (latest) {
        if (latest.license_id === payload.license_id) {
          return this.ackOf(latest.payload, await this.lastRefresh(trx));
        }

        if (payload.version <= latest.version) {
          throw problem(
            409,
            'license_stale',
            `License version ${payload.version} is not newer than ${latest.version}.`,
          );
        }
      }

      const bound = await this.repository.findBoundTenant(trx);

      if (bound && bound.activation_instance_id !== payload.tenant.ref) {
        throw problem(
          422,
          'license_invalid',
          'This install is already bound to another tenant.',
        );
      }

      const profile = await this.repository.findInstanceProfile(trx);

      if (!profile) {
        throw problem(
          404,
          'tenant_not_found',
          'The restaurant profile is not set up yet.',
        );
      }

      await this.repository.insertCurrent(trx, token, payload);
      await this.repository.applyToInstance(trx, profile, payload);
      await this.repository.markFirstContact(trx);

      return this.ackOf(payload, await this.lastRefresh(trx));
    });

    this.reader.invalidate();

    return ack;
  }

  private async verify(
    tenantRef: string,
    token: string,
  ): Promise<LicensePayload> {
    let parsed: ParsedJws;

    try {
      parsed = parseJws(token, LICENSE_TYP);
    } catch (error) {
      throw problem(
        422,
        'license_invalid',
        error instanceof JwsError ? error.message : 'jws_malformed',
      );
    }

    const key = await this.keys.keyFor(parsed.kid);

    if (!key) {
      throw problem(422, 'license_invalid', 'Unknown signing key.');
    }

    if (!verifyJws(parsed, key)) {
      throw problem(422, 'license_invalid', 'Bad signature.');
    }

    const payload = parseLicensePayload(parsed.payload, {
      productCode: this.config.productCode,
      tenantRef,
    });

    if (payload.kid !== parsed.kid) {
      throw problem(422, 'license_invalid', 'kid does not match the header.');
    }

    return payload;
  }

  private async lastRefresh(trx: Knex.Transaction): Promise<Date> {
    const state = await this.repository.lockState(trx);

    return state.last_refresh_ok_at ?? new Date();
  }

  private ackOf(payload: LicensePayload, lastRefresh: Date): LicenseAck {
    const evaluation = evaluateLicense(payload, lastRefresh, new Date());

    return {
      license_id: payload.license_id,
      version: payload.version,
      state: evaluation.state,
      enforcement_mode: evaluation.enforcement_mode,
    };
  }
}
