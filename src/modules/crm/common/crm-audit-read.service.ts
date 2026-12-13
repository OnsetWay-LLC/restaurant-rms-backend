import { Injectable, NotFoundException } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

const APP = 'app';

export interface CrmAuditQuery {
  customer_id?: string;
  entity_type?: string;
  event_type?: string;
  actor_user_id?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

export interface CrmAuditItem {
  id: string;
  customer_id: string | null;
  entity_type: string;
  entity_id: string | null;
  event_type: string;
  before_value: unknown;
  after_value: unknown;
  actor_user_id: string | null;
  actor_name: string | null;
  created_at: Date;
}

export interface CrmAuditChange {
  field: string;
  from: unknown;
  to: unknown;
}

/* B13: the same row plus `action` (= event_type) and a flat `changes` list */
export interface CrmAuditRow extends CrmAuditItem {
  action: string;
  changes: CrmAuditChange[];
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function changesOf(before: unknown, after: unknown): CrmAuditChange[] {
  const from = asObject(before);
  const to = asObject(after);
  const fields = [...new Set([...Object.keys(from), ...Object.keys(to)])];

  return fields
    .filter((f) => JSON.stringify(from[f]) !== JSON.stringify(to[f]))
    .map((f) => ({ field: f, from: from[f] ?? null, to: to[f] ?? null }));
}

export interface CrmAuditPage {
  items: CrmAuditRow[];
  total: number;
  page: number;
  limit: number;
}

/*
 * X1_REMAINING: reads the CRM audit trail (crm_audit_events) that every CRM
 * write has been filling since CRM-1. Read-only; the table stays append-only.
 */
@Injectable()
export class CrmAuditReadService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async list(query: CrmAuditQuery): Promise<CrmAuditPage> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;

    if (query.customer_id) {
      const customer = await this.db()('crm_customers')
        .withSchema(APP)
        .where({ id: query.customer_id })
        .select<{ id: string }[]>('id')
        .first();

      if (!customer) {
        throw new NotFoundException({
          code: 'CRM_CUSTOMER_NOT_FOUND',
          message: 'Customer was not found.',
        });
      }
    }

    const base = this.db()('crm_audit_events as e').withSchema(APP);

    if (query.customer_id) void base.where('e.customer_id', query.customer_id);
    if (query.entity_type) void base.where('e.entity_type', query.entity_type);
    if (query.event_type) void base.where('e.event_type', query.event_type);
    if (query.actor_user_id)
      void base.where('e.actor_user_id', query.actor_user_id);
    if (query.from) void base.where('e.created_at', '>=', query.from);
    if (query.to) void base.where('e.created_at', '<', query.to);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('e.id as count');
    const items = await base
      .clone()
      .leftJoin('sec_users as u', 'u.id', 'e.actor_user_id')
      .select<CrmAuditItem[]>(
        'e.id',
        'e.customer_id',
        'e.entity_type',
        'e.entity_id',
        'e.event_type',
        'e.before_value',
        'e.after_value',
        'e.actor_user_id',
        'u.full_name as actor_name',
        'e.created_at',
      )
      .orderBy([
        { column: 'e.created_at', order: 'desc' },
        { column: 'e.id', order: 'desc' },
      ])
      .limit(limit)
      .offset((page - 1) * limit);

    return {
      items: items.map((row) => ({
        ...row,
        action: row.event_type,
        changes: changesOf(row.before_value, row.after_value),
      })),
      total: Number(count),
      page,
      limit,
    };
  }
}
