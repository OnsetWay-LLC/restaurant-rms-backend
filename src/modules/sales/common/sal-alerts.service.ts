import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { APP } from '../sales.constants';

import { notFound } from './sal-errors';
import { PageQueryDto, pageOf } from './sal-paging';
import type { PageResult } from './sal-paging';

export interface AlertInput {
  alertType: string;
  severity?: 'info' | 'warning' | 'critical';
  customerId?: string | null;
  branchId?: string | null;
  refType?: string | null;
  refId?: string | null;
  message: string;
  assignedUserId?: string | null;
  dedupeKey: string;
}

export interface AlertRow {
  id: string;
  alert_type: string;
  severity: string;
  customer_id: string | null;
  branch_id: string | null;
  ref_type: string | null;
  ref_id: string | null;
  message: string;
  assigned_user_id: string | null;
  dedupe_key: string;
  created_at: Date;
  read_at: Date | null;
  resolved_at: Date | null;
}

/*
 * SAL alerts: overdue invoices, promise reminders, blocked contract billing,
 * credit-limit warnings. Stored (the inbox of the accountant); a message
 * with the same dedupe key is stored once.
 */
@Injectable()
export class SalAlertsService {
  constructor(private readonly databaseService: DatabaseService) {}

  async raise(
    input: AlertInput,
    db?: Knex | Knex.Transaction,
  ): Promise<boolean> {
    const connection = db ?? this.databaseService.getConnection();
    const inserted = await connection('sal_alerts')
      .withSchema(APP)
      .insert({
        alert_type: input.alertType,
        severity: input.severity ?? 'warning',
        customer_id: input.customerId ?? null,
        branch_id: input.branchId ?? null,
        ref_type: input.refType ?? null,
        ref_id: input.refId ?? null,
        message: input.message.slice(0, 500),
        assigned_user_id: input.assignedUserId ?? null,
        dedupe_key: input.dedupeKey,
      })
      .onConflict('dedupe_key')
      .ignore()
      .returning<{ id: string }[]>('id');

    return inserted.length > 0;
  }

  async list(
    query: PageQueryDto & {
      open_only?: boolean;
      customer_id?: string;
      assigned_user_id?: string;
      alert_type?: string;
    },
  ): Promise<PageResult<AlertRow>> {
    const { page, limit } = pageOf(query);
    const base = this.databaseService
      .getConnection()('sal_alerts')
      .withSchema(APP);

    if (query.open_only !== false) base.whereNull('resolved_at');
    if (query.customer_id) base.where({ customer_id: query.customer_id });
    if (query.assigned_user_id) {
      base.where({ assigned_user_id: query.assigned_user_id });
    }
    if (query.alert_type) base.where({ alert_type: query.alert_type });

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('id as count');
    const items = await base
      .clone()
      .select<AlertRow[]>('*')
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  async resolve(id: string): Promise<AlertRow> {
    const [row] = await this.databaseService
      .getConnection()('sal_alerts')
      .withSchema(APP)
      .where({ id })
      .update({ resolved_at: new Date(), read_at: new Date() })
      .returning<AlertRow[]>('*');

    if (!row) throw notFound('SAL_ALERT_NOT_FOUND', 'Alert was not found.');

    return row;
  }
}
