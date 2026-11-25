import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { ApprovalsService } from '../../approvals/approvals.service';
import type { ApprovalDocumentType } from '../../approvals/approvals.types';
import { NotificationsService } from '../../notifications/notifications.service';

import type { PurDocType } from './purchasing.constants';

const APP = 'app';

export interface DocumentEventRow {
  id: string;
  document_type: PurDocType;
  document_id: string;
  event: string;
  from_status: string | null;
  to_status: string | null;
  note: string | null;
  actor_user_id: string | null;
  actor_name: string | null;
  created_at: Date;
}

interface DocMeta {
  table: string;
  numberColumn: string;
  approval?: { type: ApprovalDocumentType; permission: string };
}

const DOC_META: Record<PurDocType, DocMeta> = {
  request: {
    table: 'pur_purchase_requests',
    numberColumn: 'request_number',
    approval: { type: 'pur_request', permission: 'pur.request.approve' },
  },
  rfq: { table: 'pur_rfqs', numberColumn: 'rfq_number' },
  order: {
    table: 'pur_purchase_orders',
    numberColumn: 'po_number',
    approval: { type: 'pur_order', permission: 'pur.order.approve' },
  },
  receipt: { table: 'pur_goods_receipts', numberColumn: 'grn_number' },
  invoice: {
    table: 'pur_invoices',
    numberColumn: 'invoice_number',
    approval: { type: 'pur_invoice', permission: 'pur.invoice.approve' },
  },
  return: { table: 'pur_returns', numberColumn: 'return_number' },
  debit_note: { table: 'pur_debit_notes', numberColumn: 'debit_note_number' },
  landed_cost: {
    table: 'pur_landed_costs',
    numberColumn: 'landed_cost_number',
  },
};

/* who else hears about a status, besides the creator of the document */
const EXTRA_RECIPIENTS: Record<string, string> = {
  'request:approved': 'pur.order.create',
  'order:sent': 'pur.receipt.create',
  'receipt:posted': 'pur.invoice.create',
  'invoice:posted': 'pur.payment.create',
  'return:posted': 'pur.invoice.post',
};

/* events that change nothing the reader cares about */
const SILENT_EVENTS = new Set([
  'created',
  'updated',
  'quote_recorded',
  'return_confirmed',
  'return_dismissed',
]);

/*
 * PUR — who did what to a document and when (every status change).
 * Every status change also notifies the people concerned (NTF types
 * pur.approval_needed / pur.document_status / pur.invoice_blocked).
 */
@Injectable()
export class PurchaseEventsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly notifications: NotificationsService,
    private readonly approvals: ApprovalsService,
  ) {}

  async log(
    trx: Knex.Transaction,
    entry: {
      type: PurDocType;
      id: string;
      event: string;
      from?: string | null;
      to?: string | null;
      note?: string | null;
      actorUserId: string | null;
    },
  ): Promise<void> {
    await trx('pur_document_events')
      .withSchema(APP)
      .insert({
        document_type: entry.type,
        document_id: entry.id,
        event: entry.event,
        from_status: entry.from ?? null,
        to_status: entry.to ?? null,
        note: entry.note?.trim().slice(0, 500) || null,
        actor_user_id: entry.actorUserId,
      });

    await this.notifyStatus(trx, entry);
  }

  /*
   * The notification of one status change, in the transaction of the
   * event (a failed action sends nothing).
   */
  private async notifyStatus(
    trx: Knex.Transaction,
    entry: {
      type: PurDocType;
      id: string;
      event: string;
      from?: string | null;
      to?: string | null;
      note?: string | null;
      actorUserId: string | null;
    },
  ): Promise<void> {
    if (SILENT_EVENTS.has(entry.event)) return;

    const meta = DOC_META[entry.type];
    const result = await trx.raw<{
      rows: { number: string; branch_id: string; created_by: string | null }[];
    }>(
      `SELECT ${meta.numberColumn} AS number, branch_id, created_by
         FROM ${APP}.${meta.table} WHERE id = ?`,
      [entry.id],
    );
    const header = result.rows[0];

    if (!header) return;

    const entity = {
      kind: `pur_${entry.type}`,
      id: entry.id,
      label: header.number,
    };
    const params = {
      document_type: entry.type,
      number: header.number,
      event: entry.event,
      status: entry.to ?? null,
      note: entry.note ?? null,
    };

    /* the previous task of this document is done */
    await this.notifications.resolve(trx, entity);

    /* waiting for a signature: the approvers of the level now waiting */
    if (meta.approval && entry.to === 'pending_approval') {
      const approvers = await this.approvals.currentApprovers(trx, {
        type: meta.approval.type,
        id: entry.id,
        number: header.number,
        branchId: header.branch_id,
        requesterIds: [header.created_by],
      });

      await this.notifications.notify(trx, {
        type: 'pur.approval_needed',
        params,
        entity,
        branchId: header.branch_id,
        actorUserId: entry.actorUserId,
        recipients: approvers
          ? { userIds: approvers }
          : {
              permissions: [
                { code: meta.approval.permission, branchId: header.branch_id },
              ],
            },
        excludeUserIds: [header.created_by],
      });

      return;
    }

    /* an invoice the 3-way match blocked: someone must decide */
    if (entry.type === 'invoice' && entry.to === 'blocked') {
      await this.notifications.notify(trx, {
        type: 'pur.invoice_blocked',
        params,
        entity,
        branchId: header.branch_id,
        actorUserId: entry.actorUserId,
        recipients: {
          permissions: [
            { code: 'pur.invoice.override_match', branchId: header.branch_id },
          ],
        },
      });
    }

    const extra = EXTRA_RECIPIENTS[`${entry.type}:${entry.to}`];

    await this.notifications.notify(trx, {
      type: 'pur.document_status',
      params,
      entity,
      branchId: header.branch_id,
      actorUserId: entry.actorUserId,
      recipients: {
        userIds: [header.created_by],
        permissions: extra ? [{ code: extra, branchId: header.branch_id }] : [],
      },
    });
  }

  async list(type: PurDocType, id: string): Promise<DocumentEventRow[]> {
    const result = await this.databaseService
      .getConnection()
      .raw<{ rows: DocumentEventRow[] }>(
        `SELECT e.id, e.document_type, e.document_id, e.event, e.from_status,
                e.to_status, e.note, e.actor_user_id,
                u.full_name AS actor_name, e.created_at
           FROM ${APP}.pur_document_events e
           LEFT JOIN ${APP}.sec_users u ON u.id = e.actor_user_id
          WHERE e.document_type = ? AND e.document_id = ?
          ORDER BY e.created_at ASC, e.id ASC`,
        [type, id],
      );

    return result.rows;
  }
}
