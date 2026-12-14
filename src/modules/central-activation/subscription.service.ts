import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { DatabaseService } from '../../database/database.service';

import { CentralClient } from './central-client';
import type { CentralResponse } from './central-client';
import { CentralLimitsService } from './central-limits.service';
import type { Resource } from './central-limits.service';
import { CentralProvisioningService } from './central-provisioning.service';
import { CentralSyncService } from './central-sync.service';
import type {
  ActOnLimitRequestDto,
  CreateLimitRequestDto,
  PortalSessionDto,
} from './dto/subscription.dto';
import { typed } from './central-typed';

/*
 * What the owner does about the subscription from inside RMS. Everything
 * commercial (quotes, payment, plans) stays in Central: RMS only asks and
 * relays, always on behalf of a signed-in user (the "actor" Central keeps
 * in its audit log).
 */
@Injectable()
export class SubscriptionService {
  constructor(
    private readonly client: CentralClient,
    private readonly provisioning: CentralProvisioningService,
    private readonly limits: CentralLimitsService,
    private readonly sync: CentralSyncService,
    private readonly databaseService: DatabaseService,
  ) {}

  async listLimitRequests(): Promise<unknown> {
    const ref = await this.tenantRef();

    return this.relay(await this.client.get(`/tenants/${ref}/limit-requests`));
  }

  async createLimitRequest(
    userId: string,
    dto: CreateLimitRequestDto,
  ): Promise<unknown> {
    const ref = await this.tenantRef();

    const body: Record<string, unknown> = {
      resource: dto.resource,
      direction: dto.direction,
      quantity: dto.quantity,
      actor: await this.actor(userId),
    };

    if (dto.note) body.note = dto.note;
    if (dto.direction === 'decrease' && dto.keep) body.keep = dto.keep;

    return this.relay(
      await this.client.post(`/tenants/${ref}/limit-requests`, body),
    );
  }

  async actOnLimitRequest(
    userId: string,
    requestId: number,
    action: string,
    dto: ActOnLimitRequestDto,
  ): Promise<unknown> {
    if (!['accept', 'decline', 'cancel'].includes(action)) {
      throw new BadRequestException({
        code: 'INVALID_ACTION',
        message: 'action must be accept, decline or cancel.',
      });
    }

    const ref = await this.tenantRef();

    return this.relay(
      await this.client.post(
        `/tenants/${ref}/limit-requests/${requestId}/${action}`,
        { actor: await this.actor(userId), ...dto },
      ),
    );
  }

  /* One-time portal URL (renewal, plan change, billing). Valid ~60 s. */
  async portalSession(userId: string, dto: PortalSessionDto): Promise<unknown> {
    const ref = await this.tenantRef();

    return this.relay(
      await this.client.post(`/tenants/${ref}/portal-sessions`, {
        purpose: dto.purpose,
        ...(dto.return_url ? { return_url: dto.return_url } : {}),
        actor: await this.actor(userId),
      }),
    );
  }

  /* "Refresh now": pull the license and report usage right away. */
  refreshNow() {
    return this.sync.tick(true);
  }

  keepCandidates(resource: Resource) {
    return this.limits.keepCandidates(resource);
  }

  /* ---------- internals ---------- */

  private async tenantRef(): Promise<string> {
    const ref = await this.provisioning.boundTenantRef();

    if (!ref) {
      throw new NotFoundException({
        code: 'SUBSCRIPTION_NOT_LINKED',
        message: 'This install is not linked to a subscription yet.',
      });
    }

    return ref;
  }

  /*
   * Central's audit log wants tenant_user_id as an integer, while RMS ids
   * are uuids. A stable number is derived from the uuid (28 bits); the name
   * and the e-mail say who it really was.
   */
  private async actor(userId: string) {
    const row = await typed<
      { full_name: string; email: string | null } | undefined
    >(
      this.databaseService
        .getConnection()('sec_users')
        .withSchema('app')
        .where({ id: userId })
        .first('full_name', 'email'),
    );

    return {
      tenant_user_id: parseInt(userId.replace(/-/g, '').slice(0, 7), 16),
      name: row?.full_name ?? 'RMS user',
      ...(row?.email ? { email: row.email } : {}),
    };
  }

  private relay(response: CentralResponse): unknown {
    if (response.ok) return response.body;

    const body = (response.body ?? {}) as {
      message?: unknown;
      detail?: unknown;
      errors?: unknown;
    };

    throw new HttpException(
      {
        code: 'CENTRAL_ERROR',
        message:
          (typeof body.message === 'string' && body.message) ||
          (typeof body.detail === 'string' && body.detail) ||
          'Central Activation refused the request.',
        errors: body.errors,
      },
      response.status >= 400 && response.status < 600 ? response.status : 502,
    );
  }
}
