import { HttpException, Injectable, Logger } from '@nestjs/common';
import type { OnApplicationBootstrap } from '@nestjs/common';

import { CentralActivationConfig } from './central-activation.config';
import { CentralClient } from './central-client';
import { CentralLicenseService } from './central-license.service';
import { CentralProvisioningRepository } from './central-provisioning.repository';
import type { ProvisioningRow } from './central-provisioning.repository';
import { problem } from './central-problem';
import type { ProvisionRequest } from './central-parsers';

export interface ProvisioningStatusBody {
  provisioning_request_id: string;
  subscription_id: number;
  tenant_ref: string;
  tenant_code: string | null;
  status: string;
  attempt: number;
  failed_step: string | null;
  error_code: string | null;
  completed_at: string | null;
}

class StepError extends Error {
  constructor(
    readonly step: string,
    readonly errorCode: string,
  ) {
    super(`${step}: ${errorCode}`);
  }
}

/*
 * POST /tenants. One install = one tenant, so "provisioning" is: apply the
 * license, fill the restaurant profile, create the owner (no password),
 * then tell Central. Idempotent on provisioning_request_id and on
 * subscription_id. The first branch is NOT created here: a branch needs its
 * own tax and commercial numbers, which only the owner knows (the setup
 * wizard asks for them).
 */
@Injectable()
export class CentralProvisioningService implements OnApplicationBootstrap {
  private readonly logger = new Logger(CentralProvisioningService.name);
  private readonly running = new Set<string>();

  constructor(
    private readonly config: CentralActivationConfig,
    private readonly repository: CentralProvisioningRepository,
    private readonly licenses: CentralLicenseService,
    private readonly client: CentralClient,
  ) {}

  /* A restart must not leave a request stuck in queued/running. */
  onApplicationBootstrap(): void {
    if (!this.config.enabled) return;

    setTimeout(() => {
      void this.repository
        .listUnfinished()
        .then((rows) => rows.forEach((row) => this.schedule(row)))
        .catch((error: unknown) =>
          this.logger.warn(`resume failed: ${this.messageOf(error)}`),
        );
    }, 5000).unref();
  }

  async request(
    dto: ProvisionRequest,
  ): Promise<{ status: 200 | 202; body: ProvisioningStatusBody }> {
    const sameRequest = await this.repository.findById(
      dto.provisioning_request_id,
    );

    if (sameRequest) {
      return this.answer(sameRequest);
    }

    const sameSubscription = await this.repository.findBySubscription(
      dto.subscription_id,
    );

    if (sameSubscription) {
      /* "a second request for a subscription that already has a tenant
         returns that tenant and never creates a second one" */
      return this.answer(sameSubscription);
    }

    const other = await this.repository.findLatestByTenant(dto.tenant_ref);

    if (other) {
      return this.answer(other);
    }

    const bound = await this.boundTenant();

    if (bound && bound !== dto.tenant_ref) {
      throw problem(
        409,
        'subscription_already_provisioned',
        'This install already belongs to another tenant.',
      );
    }

    await this.repository.insert({
      provisioning_request_id: dto.provisioning_request_id,
      subscription_id: dto.subscription_id,
      tenant_ref: dto.tenant_ref.toLowerCase(),
      /* the license is kept in central_licenses once applied */
      request: {
        owner: dto.owner,
        business: dto.business,
        license: dto.license,
      },
    });

    const row = await this.repository.findById(dto.provisioning_request_id);

    if (!row) throw problem(500, 'internal_error', 'Request was not stored.');

    this.schedule(row);

    return { status: 202, body: this.view(row) };
  }

  async boundTenantRef(): Promise<string | null> {
    return this.boundTenant();
  }

  /* The tenant of this install; any other ref is unknown here. */
  async assertTenant(tenantRef: string): Promise<void> {
    const bound = await this.boundTenant();

    if (!bound || bound.toLowerCase() !== tenantRef.toLowerCase()) {
      throw problem(404, 'tenant_not_found', 'Unknown tenant.');
    }
  }

  async statusOf(tenantRef: string): Promise<ProvisioningStatusBody> {
    const row = await this.repository.findLatestByTenant(
      tenantRef.toLowerCase(),
    );

    if (!row) {
      throw problem(
        404,
        'tenant_not_found',
        'No provisioning for this tenant.',
      );
    }

    return this.view(row);
  }

  /* ---------- internals ---------- */

  private async boundTenant(): Promise<string | null> {
    const row = await this.repository.transaction(async (trx) => {
      const found: unknown = await trx('instance_subscription')
        .withSchema('app')
        .first('activation_instance_id');

      return found as { activation_instance_id: string } | undefined;
    });

    return row?.activation_instance_id ?? null;
  }

  private answer(row: ProvisioningRow): {
    status: 200 | 202;
    body: ProvisioningStatusBody;
  } {
    return {
      status: row.status === 'succeeded' ? 200 : 202,
      body: this.view(row),
    };
  }

  private view(row: ProvisioningRow): ProvisioningStatusBody {
    return {
      provisioning_request_id: row.provisioning_request_id,
      subscription_id: Number(row.subscription_id),
      tenant_ref: row.tenant_ref,
      tenant_code: row.tenant_code,
      status: row.status,
      attempt: row.attempt,
      failed_step: row.failed_step,
      error_code: row.error_code,
      completed_at: row.completed_at ? row.completed_at.toISOString() : null,
    };
  }

  private schedule(row: ProvisioningRow): void {
    if (this.running.has(row.provisioning_request_id)) return;

    this.running.add(row.provisioning_request_id);

    setImmediate(() => {
      void this.run(row.provisioning_request_id).finally(() =>
        this.running.delete(row.provisioning_request_id),
      );
    });
  }

  private async run(id: string): Promise<void> {
    const row = await this.repository.findById(id);

    if (!row || row.status === 'succeeded') return;

    await this.repository.markRunning(id);

    const request = row.request as {
      owner: ProvisionRequest['owner'];
      business: ProvisionRequest['business'];
      license: string;
    };

    try {
      await this.step('license', async () => {
        try {
          await this.licenses.receive(row.tenant_ref, request.license);
        } catch (error) {
          /* a retry: the same license is already stored */
          if (error instanceof HttpException && error.getStatus() === 409) {
            return;
          }

          throw error;
        }
      });

      await this.step('profile_and_owner', () =>
        this.repository.transaction(async (trx) => {
          await this.repository.setupProfile(trx, {
            name: request.business.name,
            currency: request.business.currency ?? null,
            email: request.owner.email,
          });

          await this.repository.ensureOwner(trx, {
            name: request.owner.name,
            email: request.owner.email,
            phone: request.owner.phone ?? null,
            locale: request.owner.locale ?? null,
          });
        }),
      );

      const code = this.config.tenantCode;

      await this.repository.markSucceeded(id, code);
    } catch (error) {
      const failed =
        error instanceof StepError
          ? error
          : new StepError('unknown', this.messageOf(error));

      this.logger.error(`Provisioning ${id} failed at ${failed.step}`);
      await this.repository.markFailed(id, failed.step, failed.errorCode);
    }

    await this.callback(id);
  }

  private async step(name: string, work: () => Promise<unknown>) {
    try {
      await work();
    } catch (error) {
      if (error instanceof HttpException) {
        const body = error.getResponse();
        const code =
          typeof body === 'object' &&
          body !== null &&
          typeof (body as { code?: unknown }).code === 'string'
            ? (body as { code: string }).code
            : `http_${error.getStatus()}`;

        throw new StepError(name, code);
      }

      throw new StepError(name, this.messageOf(error));
    }
  }

  /* Tells Central the outcome. A lost callback is repaired by Central's
     reconciliation (GET /tenants/{ref}/provisioning). */
  private async callback(id: string): Promise<void> {
    if (!this.config.outboundReady) return;

    const row = await this.repository.findById(id);

    if (!row) return;

    try {
      const response = await this.client.post(
        `/provisioning-requests/${id}/result`,
        {
          provisioning_request_id: id,
          status: row.status,
          tenant_ref: row.tenant_ref,
          tenant_code: row.tenant_code,
          failed_step: row.failed_step,
          error_code: row.error_code,
        },
      );

      if (!response.ok) {
        this.logger.warn(`Provisioning callback answered ${response.status}`);
      }
    } catch (error) {
      this.logger.warn(
        `Provisioning callback failed: ${this.messageOf(error)}`,
      );
    }
  }

  private messageOf(error: unknown): string {
    return error instanceof Error ? error.message : 'unknown_error';
  }
}
