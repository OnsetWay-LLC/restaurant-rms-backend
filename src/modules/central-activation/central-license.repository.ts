import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type { LicensePayload, StoredLicense } from './central-license.types';

const APP = 'app';

export interface CentralStateRow {
  last_refresh_ok_at: Date | null;
  last_refresh_attempt_at: Date | null;
  last_refresh_error: string | null;
}

export interface InstanceProfile {
  restaurant_profile_id: string;
  currency_code: string;
}

@Injectable()
export class CentralLicenseRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  transaction<T>(work: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.databaseService.getConnection().transaction(work);
  }

  /* Serialises every license delivery (one install = one state row). */
  async lockState(trx: Knex.Transaction): Promise<CentralStateRow> {
    const row: unknown = await trx('central_state')
      .withSchema(APP)
      .forUpdate()
      .first();

    return row as CentralStateRow;
  }

  async getState(): Promise<CentralStateRow | undefined> {
    const row: unknown = await this.databaseService
      .getConnection()('central_state')
      .withSchema(APP)
      .first();

    return row as CentralStateRow | undefined;
  }

  /* First contact only: later refreshes move the clock in phase 4. */
  async markFirstContact(trx: Knex.Transaction): Promise<void> {
    await trx.raw(
      `UPDATE ${APP}.central_state
          SET last_refresh_ok_at = COALESCE(last_refresh_ok_at, now())`,
    );
  }

  /* A refresh from Central answered (200 or 304): the offline clock restarts. */
  async markRefreshOk(): Promise<void> {
    await this.databaseService.getConnection().raw(
      `UPDATE ${APP}.central_state
          SET last_refresh_ok_at = now(), last_refresh_attempt_at = now(),
              last_refresh_error = NULL`,
    );
  }

  async markRefreshFailed(message: string): Promise<void> {
    await this.databaseService.getConnection().raw(
      `UPDATE ${APP}.central_state
          SET last_refresh_attempt_at = now(), last_refresh_error = ?`,
      [message.slice(0, 500)],
    );
  }

  async latestOf(
    trx: Knex.Transaction,
    tenantRef: string,
  ): Promise<StoredLicense | undefined> {
    const row: unknown = await trx('central_licenses')
      .withSchema(APP)
      .where({ tenant_ref: tenantRef })
      .orderBy('version', 'desc')
      .first();

    return row as StoredLicense | undefined;
  }

  async findCurrent(): Promise<StoredLicense | undefined> {
    const row: unknown = await this.databaseService
      .getConnection()('central_licenses')
      .withSchema(APP)
      .where({ is_current: true })
      .first();

    return row as StoredLicense | undefined;
  }

  async insertCurrent(
    trx: Knex.Transaction,
    token: string,
    payload: LicensePayload,
  ): Promise<void> {
    await trx('central_licenses')
      .withSchema(APP)
      .where({ tenant_ref: payload.tenant.ref, is_current: true })
      .update({ is_current: false });

    await trx('central_licenses')
      .withSchema(APP)
      .insert({
        license_id: payload.license_id,
        tenant_ref: payload.tenant.ref,
        version: payload.version,
        kid: payload.kid,
        token,
        payload: JSON.stringify(payload),
        is_current: true,
      });
  }

  async findInstanceProfile(
    trx: Knex.Transaction,
  ): Promise<InstanceProfile | undefined> {
    const row: unknown = await trx('restaurant_profile')
      .withSchema(APP)
      .select({
        restaurant_profile_id: 'id',
        currency_code: 'currency_code',
      })
      .first();

    return row as InstanceProfile | undefined;
  }

  async findBoundTenant(
    trx: Knex.Transaction,
  ): Promise<{ activation_instance_id: string } | undefined> {
    const row: unknown = await trx('instance_subscription')
      .withSchema(APP)
      .select('activation_instance_id')
      .first();

    return row as { activation_instance_id: string } | undefined;
  }

  /*
   * The commercial identity and the limits of this install. The existing
   * limit checks (branches, warehouses) read instance_limits, so a new
   * license takes effect there at once. The branch store is free and is not
   * counted, so the warehouse limit is the license value as it is.
   */
  async applyToInstance(
    trx: Knex.Transaction,
    profile: InstanceProfile,
    payload: LicensePayload,
  ): Promise<void> {
    const graceEnds = new Date(
      Date.parse(payload.subscription.expires_at) +
        payload.expiry_policy.grace_days * 86_400_000,
    );

    await trx.raw(
      `INSERT INTO ${APP}.instance_subscription
         (restaurant_profile_id, activation_instance_id, activation_subscription_id,
          plan_code, status, billing_cycle, price_amount, currency_code,
          starts_at, ends_at, grace_ends_at, last_synced_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, now())
       ON CONFLICT (restaurant_profile_id) DO UPDATE SET
         activation_instance_id = EXCLUDED.activation_instance_id,
         activation_subscription_id = EXCLUDED.activation_subscription_id,
         plan_code = EXCLUDED.plan_code,
         status = EXCLUDED.status,
         billing_cycle = EXCLUDED.billing_cycle,
         currency_code = EXCLUDED.currency_code,
         starts_at = EXCLUDED.starts_at,
         ends_at = EXCLUDED.ends_at,
         grace_ends_at = EXCLUDED.grace_ends_at,
         last_synced_at = now(),
         updated_at = now()`,
      [
        profile.restaurant_profile_id,
        payload.tenant.ref,
        String(payload.subscription.id),
        payload.subscription.plan.name.slice(0, 100),
        payload.status,
        payload.subscription.billing_period,
        profile.currency_code,
        payload.subscription.starts_at,
        payload.subscription.expires_at,
        graceEnds.toISOString(),
      ],
    );

    await trx.raw(
      `INSERT INTO ${APP}.instance_limits
         (restaurant_profile_id, users_limit, branches_limit, warehouses_limit, last_synced_at)
       VALUES (?, ?, ?, ?, now())
       ON CONFLICT (restaurant_profile_id) DO UPDATE SET
         users_limit = EXCLUDED.users_limit,
         branches_limit = EXCLUDED.branches_limit,
         warehouses_limit = EXCLUDED.warehouses_limit,
         last_synced_at = now(),
         updated_at = now()`,
      [
        profile.restaurant_profile_id,
        Math.max(1, payload.limits.users),
        payload.limits.branches,
        payload.limits.warehouses,
      ],
    );
  }
}
