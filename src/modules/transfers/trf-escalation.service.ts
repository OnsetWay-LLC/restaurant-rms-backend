import { Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { NotificationsService } from '../notifications/notifications.service';
import type { NotifyInput } from '../notifications/notifications.types';

import { TrfSettingsService } from './trf-settings.service';
import { TransfersService } from './transfers.service';
import type { EscalationRunResult, PendingVarianceRow } from './trf-wave.types';
import type { Transfer } from './transfers.types';

const APP_SCHEMA = 'app';

interface WaitingApprovalRow {
  id: string;
  transfer_number: string;
  source_branch_id: string | null;
  destination_branch_id: string | null;
  status: string;
  waiting_since: Date;
  ref_key: string;
  age_hours: string;
}

interface WaitingVarianceRow {
  id: string;
  transfer_number: string;
  source_branch_id: string | null;
  destination_branch_id: string | null;
  status: string;
  waiting_since: Date;
  pending_qty: string;
  age_hours: string;
}

interface LogLevelRow {
  entity_id: string;
  level: number;
}

/*
 * FR-TRF-016 / BR-TRF-14 — time-based escalation of what is stuck:
 *
 *  - a request waiting for an approval level: reminder to the current
 *    approvers after approval_remind_after_hours (default 24), then to
 *    the holders of trf.escalation.receive (general manager) after
 *    approval_escalate_after_hours (default 48);
 *  - a rejected quantity nobody returned or wrote off: the people who
 *    can classify it after variance_escalate_after_hours (default 72),
 *    then the general manager after variance_escalate_2_after_hours
 *    (default 7 days) — shown as "very late" in the pending list.
 *
 * Idempotent: trf_escalation_log has one row per (entity, level, round),
 * the notification is sent only when that row is new. The existing
 * notification types are reused (no new type for the frontend).
 */
@Injectable()
export class TrfEscalationService {
  private readonly logger = new Logger(TrfEscalationService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: TrfSettingsService,
    private readonly approvals: ApprovalsService,
    private readonly notifications: NotificationsService,
    private readonly transfersService: TransfersService,
  ) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  async run(): Promise<EscalationRunResult> {
    const result: EscalationRunResult = {
      approvals_reminded: 0,
      approvals_escalated: 0,
      variances_escalated: 0,
      resolved: 0,
    };
    const settings = await this.settings.get();

    if (!settings.escalation_enabled) {
      return result;
    }

    for (const row of await this.waitingApprovals()) {
      const hours = Number(row.age_hours);
      const levels: number[] = [];

      if (hours >= settings.approval_remind_after_hours) levels.push(1);
      if (hours >= settings.approval_escalate_after_hours) levels.push(2);

      for (const level of levels) {
        const sent = await this.escalateApproval(row, level, hours);

        if (sent && level === 1) result.approvals_reminded += 1;
        if (sent && level === 2) result.approvals_escalated += 1;
      }
    }

    const variances = await this.waitingVariances();

    for (const row of variances) {
      const hours = Number(row.age_hours);
      const levels: number[] = [];

      if (hours >= settings.variance_escalate_after_hours) levels.push(1);
      if (hours >= settings.variance_escalate_2_after_hours) levels.push(2);

      for (const level of levels) {
        if (await this.escalateVariance(row, level, hours)) {
          result.variances_escalated += 1;
        }
      }
    }

    result.resolved = await this.markResolved(variances.map((row) => row.id));

    return result;
  }

  /*
   * GET /transfers/pending-variances
   */
  async listPending(branchId?: string): Promise<PendingVarianceRow[]> {
    const [approvals, variances, levels] = await Promise.all([
      this.waitingApprovals(),
      this.waitingVariances(),
      this.knex<LogLevelRow>('trf_escalation_log')
        .withSchema(APP_SCHEMA)
        .select('entity_id')
        .max<LogLevelRow[]>('level as level')
        .whereNull('resolved_at')
        .groupBy('entity_id'),
    ]);
    const levelOf = new Map(
      levels.map((row) => [row.entity_id, Number(row.level)]),
    );
    const inBranch = (
      source: string | null,
      destination: string | null,
    ): boolean => !branchId || source === branchId || destination === branchId;

    const rows: PendingVarianceRow[] = [];

    for (const row of variances) {
      if (!inBranch(row.source_branch_id, row.destination_branch_id)) continue;

      const level = levelOf.get(row.id) ?? 0;

      rows.push({
        kind: 'variance',
        transfer_id: row.id,
        transfer_number: row.transfer_number,
        source_branch_id: row.source_branch_id,
        destination_branch_id: row.destination_branch_id,
        status: row.status,
        pending_since: row.waiting_since,
        age_hours: Math.floor(Number(row.age_hours)),
        pending_qty: Number(row.pending_qty).toFixed(4),
        escalation_level: level,
        is_critical: level >= 2,
      });
    }

    for (const row of approvals) {
      if (!inBranch(row.source_branch_id, row.destination_branch_id)) continue;

      const level = levelOf.get(row.id) ?? 0;

      if (level === 0) continue;

      rows.push({
        kind: 'approval',
        transfer_id: row.id,
        transfer_number: row.transfer_number,
        source_branch_id: row.source_branch_id,
        destination_branch_id: row.destination_branch_id,
        status: row.status,
        pending_since: row.waiting_since,
        age_hours: Math.floor(Number(row.age_hours)),
        pending_qty: null,
        escalation_level: level,
        is_critical: level >= 2,
      });
    }

    return rows.sort((a, b) => b.age_hours - a.age_hours);
  }

  /*
   * ---------- queries ----------
   */

  private async waitingApprovals(): Promise<WaitingApprovalRow[]> {
    const result: { rows: WaitingApprovalRow[] } = await this.knex.raw(`
      SELECT t.id, t.transfer_number, t.source_branch_id,
             t.destination_branch_id, t.status, w.waiting_since,
             (EXTRACT(EPOCH FROM t.submitted_at)::bigint || ':' || w.signed)
               AS ref_key,
             (EXTRACT(EPOCH FROM (now() - w.waiting_since)) / 3600)::text
               AS age_hours
      FROM ${APP_SCHEMA}.trf_transfers t
      CROSS JOIN LATERAL (
        SELECT GREATEST(t.submitted_at, COALESCE(MAX(d.created_at), t.submitted_at))
                 AS waiting_since,
               COUNT(*) FILTER (WHERE d.decision = 'approved') AS signed
        FROM ${APP_SCHEMA}.apr_decisions d
        WHERE d.document_type = 'trf_transfer'
          AND d.document_id = t.id
          AND d.created_at >= t.submitted_at
      ) w
      WHERE t.status = 'pending_approval' AND t.submitted_at IS NOT NULL
    `);

    return result.rows;
  }

  private async waitingVariances(): Promise<WaitingVarianceRow[]> {
    const result: { rows: WaitingVarianceRow[] } = await this.knex.raw(`
      SELECT t.id, t.transfer_number, t.source_branch_id,
             t.destination_branch_id, t.status, p.waiting_since,
             p.pending_qty::text AS pending_qty,
             (EXTRACT(EPOCH FROM (now() - p.waiting_since)) / 3600)::text
               AS age_hours
      FROM ${APP_SCHEMA}.trf_transfers t
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(GREATEST(LEAST(
                 l.issued_qty - l.received_qty - l.returned_qty - l.written_off_qty,
                 l.rejected_qty - l.returned_qty - l.written_off_qty), 0)), 0)
                 AS pending_qty,
               COALESCE(
                 (SELECT MAX(v.created_at) FROM ${APP_SCHEMA}.trf_vouchers v
                   WHERE v.transfer_id = t.id AND v.voucher_type = 'GRV'),
                 t.issued_at, t.created_at) AS waiting_since
        FROM ${APP_SCHEMA}.trf_transfer_lines l
        WHERE l.transfer_id = t.id
      ) p
      WHERE t.status IN ('in_transit', 'received') AND p.pending_qty > 0
    `);

    return result.rows;
  }

  /*
   * ---------- escalation ----------
   */

  private escalateApproval(
    row: WaitingApprovalRow,
    level: number,
    hours: number,
  ): Promise<boolean> {
    return this.knex.transaction(async (trx) => {
      if (
        !(await this.insertLog(
          trx,
          'approval',
          row.id,
          level,
          row.ref_key,
          level === 1 ? 'approvers' : 'general_manager',
        ))
      ) {
        return false;
      }

      const transfer = await trx<Transfer>('trf_transfers')
        .withSchema(APP_SCHEMA)
        .where({ id: row.id })
        .first();

      if (!transfer) return false;

      const entity = {
        kind: 'transfer',
        id: transfer.id,
        label: transfer.transfer_number,
      };
      let recipients: NotifyInput['recipients'];

      if (level === 1) {
        const userIds = await this.approvals.currentApprovers(
          trx,
          this.transfersService.approvalDocument(transfer),
        );

        recipients = userIds
          ? { userIds }
          : {
              permissions: [
                {
                  code: 'trf.transfer_request.approve',
                  branchId: transfer.source_branch_id,
                },
              ],
            };
      } else {
        recipients = {
          permissions: [{ code: 'trf.escalation.receive', branchId: null }],
        };
      }

      await this.notifications.notify(trx, {
        type: 'transfer.pending_approval',
        params: await this.params(
          trx,
          transfer,
          `Waiting ${Math.floor(hours)}h`,
        ),
        entity,
        branchId: transfer.source_branch_id,
        actorUserId: null,
        recipients,
        excludeUserIds: [transfer.created_by, transfer.submitted_by],
        dedupeKey: `trf-esc:approval:${row.id}:${level}:${row.ref_key}`,
      });

      return true;
    });
  }

  private escalateVariance(
    row: WaitingVarianceRow,
    level: number,
    hours: number,
  ): Promise<boolean> {
    return this.knex.transaction(async (trx) => {
      if (
        !(await this.insertLog(
          trx,
          'variance',
          row.id,
          level,
          '',
          level === 1 ? 'inventory_manager' : 'general_manager',
        ))
      ) {
        return false;
      }

      const transfer = await trx<Transfer>('trf_transfers')
        .withSchema(APP_SCHEMA)
        .where({ id: row.id })
        .first();

      if (!transfer) return false;

      await this.notifications.notify(trx, {
        type: 'transfer.variance_to_classify',
        params: await this.params(
          trx,
          transfer,
          level === 1
            ? `Unclassified for ${Math.floor(hours)}h`
            : `Very late: unclassified for ${Math.floor(hours)}h`,
        ),
        entity: {
          kind: 'transfer',
          id: transfer.id,
          label: transfer.transfer_number,
        },
        branchId: transfer.destination_branch_id,
        actorUserId: null,
        recipients:
          level === 1
            ? {
                permissions: [
                  {
                    code: 'trf.variance.classify',
                    branchId: transfer.source_branch_id,
                  },
                  {
                    code: 'trf.variance.classify',
                    branchId: transfer.destination_branch_id,
                  },
                ],
              }
            : {
                permissions: [
                  { code: 'trf.escalation.receive', branchId: null },
                ],
              },
        dedupeKey: `trf-esc:variance:${row.id}:${level}`,
      });

      return true;
    });
  }

  private async params(
    trx: Knex.Transaction,
    transfer: Transfer,
    reason: string,
  ): Promise<Record<string, unknown>> {
    return {
      transfer_number: transfer.transfer_number,
      source_warehouse_name: await this.notifications.warehouseName(
        trx,
        transfer.source_warehouse_id,
      ),
      destination_warehouse_name: await this.notifications.warehouseName(
        trx,
        transfer.destination_warehouse_id,
      ),
      reason,
    };
  }

  /*
   * true → the row is new (the level was not escalated before).
   */
  private async insertLog(
    trx: Knex.Transaction,
    entityType: 'approval' | 'variance',
    entityId: string,
    level: number,
    refKey: string,
    escalatedTo: string,
  ): Promise<boolean> {
    const rows = await trx('trf_escalation_log')
      .withSchema(APP_SCHEMA)
      .insert({
        entity_type: entityType,
        entity_id: entityId,
        transfer_id: entityId,
        level,
        ref_key: refKey,
        escalated_to: escalatedTo,
      })
      .onConflict(['entity_type', 'entity_id', 'level', 'ref_key'])
      .ignore()
      .returning<{ id: string }[]>('id');

    return rows.length > 0;
  }

  /*
   * What is no longer waiting leaves the pending list; the row keeps the
   * time to resolve (resolved_at - escalated_at).
   */
  private async markResolved(stillPendingVariances: string[]): Promise<number> {
    const stillPendingApprovals = (await this.waitingApprovals()).map(
      (row) => row.id,
    );

    const variances = await this.knex('trf_escalation_log')
      .withSchema(APP_SCHEMA)
      .where({ entity_type: 'variance' })
      .whereNull('resolved_at')
      .whereNotIn('entity_id', stillPendingVariances)
      .update({ resolved_at: new Date() });

    const approvals = await this.knex('trf_escalation_log')
      .withSchema(APP_SCHEMA)
      .where({ entity_type: 'approval' })
      .whereNull('resolved_at')
      .whereNotIn('entity_id', stillPendingApprovals)
      .update({ resolved_at: new Date() });

    return variances + approvals;
  }

  logFailure(error: unknown): void {
    this.logger.error(`Transfer escalation failed: ${String(error)}`);
  }
}
