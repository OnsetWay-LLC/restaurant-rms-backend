import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { CrmAuditService } from '../common/crm-audit.service';
import type {
  CreateManualVisitDto,
  ListVisitsQueryDto,
} from '../dto/visit.dto';

const APP = 'app';

export interface VisitRow {
  id: string;
  customer_id: string;
  branch_id: string;
  order_id: string | null;
  channel: string;
  party_size: number | null;
  checked_in_at: Date;
  checked_out_at: Date | null;
  is_voided: boolean;
  created_by: string | null;
}

/*
 * FR-CRM-004 — the customer's visits. A visit tied to a POS order is
 * created by the order flow (POS phase); a manual visit (no order) is
 * written here. A voided order marks its visit and is not counted.
 */
@Injectable()
export class VisitsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: CrmAuditService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private async assertCustomer(customerId: string): Promise<{
    anonymized_at: Date | null;
  }> {
    const row = await this.db()<{ id: string; anonymized_at: Date | null }>(
      'crm_customers',
    )
      .withSchema(APP)
      .select('id', 'anonymized_at')
      .where({ id: customerId })
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }

    return row;
  }

  async list(customerId: string, query: ListVisitsQueryDto) {
    await this.assertCustomer(customerId);

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const build = () => {
      const q = this.db()('crm_customer_visits as v')
        .withSchema(APP)
        .join('branches as b', 'b.id', 'v.branch_id')
        .where('v.customer_id', customerId);

      if (query.branch_id) q.where('v.branch_id', query.branch_id);

      return q;
    };

    const [rows, count] = await Promise.all([
      build()
        .select(
          'v.id',
          'v.branch_id',
          'b.name as branch_name',
          'v.order_id',
          'v.channel',
          'v.party_size',
          'v.checked_in_at',
          'v.checked_out_at',
          'v.is_voided',
        )
        .orderBy('v.checked_in_at', 'desc')
        .limit(limit)
        .offset((page - 1) * limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    const items = rows.map((r: { order_id: string | null }) => ({
      ...r,
      without_order: r.order_id === null,
    }));

    return { items, total: Number(count?.count ?? 0), page, limit };
  }

  async createManual(
    customerId: string,
    dto: CreateManualVisitDto,
    user: AuthenticatedUserContext,
  ) {
    const customer = await this.assertCustomer(customerId);

    if (customer.anonymized_at) {
      throw new ConflictException({
        code: 'CRM_CUSTOMER_ANONYMIZED',
        message: 'An anonymized customer file cannot be changed.',
      });
    }

    const branch = await this.db()<{ id: string }>('branches')
      .withSchema(APP)
      .select('id')
      .where({ id: dto.branch_id })
      .first();

    if (!branch) {
      throw new UnprocessableEntityException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    return this.db().transaction(async (trx) => {
      const [visit] = await trx('crm_customer_visits')
        .withSchema(APP)
        .insert({
          customer_id: customerId,
          branch_id: dto.branch_id,
          order_id: null,
          channel: 'manual',
          party_size: dto.party_size ?? null,
          checked_in_at: dto.checked_in_at ?? trx.fn.now(),
          created_by: user.claims.sub,
        })
        .returning<VisitRow[]>('*');

      await this.audit.record(
        {
          customerId,
          entityType: 'crm_customer_visit',
          entityId: visit.id,
          eventType: 'manual_visit_created',
          after: {
            branch_id: dto.branch_id,
            party_size: dto.party_size ?? null,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return visit;
    });
  }
}
