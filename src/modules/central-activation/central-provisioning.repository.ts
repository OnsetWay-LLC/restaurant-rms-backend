import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import { typed } from './central-typed';

const APP = 'app';

export type ProvisioningStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface ProvisioningRow {
  provisioning_request_id: string;
  subscription_id: number;
  tenant_ref: string;
  tenant_code: string | null;
  status: ProvisioningStatus;
  attempt: number;
  failed_step: string | null;
  error_code: string | null;
  request: Record<string, unknown>;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface OwnerInput {
  name: string;
  email: string;
  phone: string | null;
  locale: string | null;
}

@Injectable()
export class CentralProvisioningRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(work: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.db.transaction(work);
  }

  async findById(id: string): Promise<ProvisioningRow | undefined> {
    const row: unknown = await this.db('central_provisioning')
      .withSchema(APP)
      .where({ provisioning_request_id: id })
      .first();

    return row as ProvisioningRow | undefined;
  }

  async findBySubscription(
    subscriptionId: number,
  ): Promise<ProvisioningRow | undefined> {
    const row: unknown = await this.db('central_provisioning')
      .withSchema(APP)
      .where({ subscription_id: subscriptionId })
      .first();

    return row as ProvisioningRow | undefined;
  }

  async findLatestByTenant(
    tenantRef: string,
  ): Promise<ProvisioningRow | undefined> {
    const row: unknown = await this.db('central_provisioning')
      .withSchema(APP)
      .where({ tenant_ref: tenantRef })
      .orderBy('created_at', 'desc')
      .first();

    return row as ProvisioningRow | undefined;
  }

  async insert(row: {
    provisioning_request_id: string;
    subscription_id: number;
    tenant_ref: string;
    request: Record<string, unknown>;
  }): Promise<void> {
    await this.db('central_provisioning')
      .withSchema(APP)
      .insert({ ...row, status: 'queued', attempt: 0 });
  }

  async markRunning(id: string): Promise<void> {
    await this.db.raw(
      `UPDATE ${APP}.central_provisioning
          SET status = 'running', attempt = attempt + 1,
              failed_step = NULL, error_code = NULL, updated_at = now()
        WHERE provisioning_request_id = ?`,
      [id],
    );
  }

  async markSucceeded(id: string, tenantCode: string): Promise<void> {
    await this.db('central_provisioning')
      .withSchema(APP)
      .where({ provisioning_request_id: id })
      .update({
        status: 'succeeded',
        tenant_code: tenantCode,
        failed_step: null,
        error_code: null,
        completed_at: new Date(),
        updated_at: new Date(),
      });
  }

  async markFailed(id: string, step: string, errorCode: string): Promise<void> {
    await this.db('central_provisioning')
      .withSchema(APP)
      .where({ provisioning_request_id: id })
      .update({
        status: 'failed',
        failed_step: step,
        error_code: errorCode.slice(0, 100),
        completed_at: new Date(),
        updated_at: new Date(),
      });
  }

  /* Requests left queued/running by a restart are picked up again. */
  async listUnfinished(): Promise<ProvisioningRow[]> {
    const rows: unknown = await this.db('central_provisioning')
      .withSchema(APP)
      .whereIn('status', ['queued', 'running'])
      .orderBy('created_at');

    return rows as ProvisioningRow[];
  }

  /* ---------- the install itself ---------- */

  async setupProfile(
    trx: Knex.Transaction,
    input: { name: string; currency: string | null; email: string },
  ): Promise<void> {
    const patch: Record<string, unknown> = {
      name: input.name,
      legal_name: input.name,
      email: input.email,
      updated_at: new Date(),
    };

    /* BR-GEN-06: the base currency is locked after the first posting. */
    if (input.currency) {
      const posted: unknown = await trx('acc_journal_entries')
        .withSchema(APP)
        .whereIn('status', ['posted', 'reversed'])
        .first('id');

      if (!posted) {
        patch.currency_code = input.currency.toUpperCase();
      }
    }

    await trx('restaurant_profile').withSchema(APP).update(patch);
  }

  /*
   * The owner: no password, must change it, e-mail already verified by
   * Central. If the user already exists (re-run), nothing is overwritten
   * except that the OWNER role is made sure of.
   */
  async ensureOwner(
    trx: Knex.Transaction,
    owner: OwnerInput,
  ): Promise<{ userId: string; created: boolean }> {
    const email = owner.email.trim().toLowerCase();

    const role = await typed<{ id: string } | undefined>(
      trx('sec_roles').withSchema(APP).where({ code: 'OWNER' }).first('id'),
    );

    if (!role) {
      throw new Error('owner_role_missing');
    }

    const existing = await typed<{ id: string } | undefined>(
      trx('sec_users')
        .withSchema(APP)
        .whereRaw('lower(email) = ?', [email])
        .first('id'),
    );

    let userId: string;
    let created = false;

    if (existing) {
      userId = existing.id;
    } else {
      let phone = owner.phone?.trim() || null;

      if (phone) {
        const taken: unknown = await trx('sec_users')
          .withSchema(APP)
          .where({ phone })
          .first('id');

        if (taken) phone = null;
      }

      const [row] = await typed<{ id: string }[]>(
        trx('sec_users')
          .withSchema(APP)
          .insert({
            username: email.slice(0, 100),
            email,
            email_verified_at: new Date(),
            phone,
            full_name: owner.name.trim().slice(0, 200),
            password_hash: null,
            must_change_password: true,
            locale_code: owner.locale ? owner.locale.slice(0, 20) : null,
            status: 'active',
          })
          .returning('id'),
      );

      userId = row.id;
      created = true;
    }

    const hasRole = await typed<unknown>(
      trx('sec_user_scope_assignments')
        .withSchema(APP)
        .where({ user_id: userId, role_id: role.id, scope_type: 'tenant' })
        .whereNull('effective_to')
        .first('id'),
    );

    if (!hasRole) {
      await trx('sec_user_scope_assignments').withSchema(APP).insert({
        user_id: userId,
        role_id: role.id,
        scope_type: 'tenant',
        branch_id: null,
        station_id: null,
        created_by: userId,
      });
    }

    return { userId, created };
  }
}
