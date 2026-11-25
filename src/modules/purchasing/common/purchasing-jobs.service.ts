import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { previousMonth } from '../supplier-items/supplier-alerts.controller';
import { SupplierItemsService } from '../supplier-items/supplier-items.service';
import { SupplierScoreSnapshotsService } from '../supplier-items/supplier-score-snapshots.service';

const APP = 'app';
const TICK_MS = 15 * 60 * 1000;

/* agreements ending within this many days raise an alert */
export const AGREEMENT_ALERT_DAYS = 14;
/* a sent RFQ without an answer after this many days (when no link expiry is set) */
export const RFQ_NO_RESPONSE_DAYS = 7;

/*
 * PUR — the daily jobs, from a plain timer (no queue), like the CRM and
 * FX jobs:
 *  - FR-PUR-003 the supplier scores of the previous month
 *  - FR-PUR-002 alerts for agreements about to expire
 *  - FR-PUR-004 RFQ suppliers that never answered become "no_response"
 */
@Injectable()
export class PurchasingJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(PurchasingJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private lastDaily = '';

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly items: SupplierItemsService,
    private readonly scores: SupplierScoreSnapshotsService,
    private readonly notifications: NotificationsService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    const today = new Date().toISOString().slice(0, 10);

    if (this.lastDaily === today) return;

    this.lastDaily = today;

    await this.safely('supplier scores', async () => {
      const range = previousMonth(new Date());

      await this.scores.recalculate(range.from, range.to);
    });
    await this.safely('agreement alerts', () => this.alertExpiring());
    await this.safely('rfq no response', () => this.markNoResponse());
  }

  async alertExpiring(): Promise<number> {
    const expiring = await this.items.expiring(AGREEMENT_ALERT_DAYS);

    for (const row of expiring) {
      await this.notifications.notifySafe({
        type: 'pur.document_status',
        params: {
          document_type: 'supplier_item',
          number: `${row.supplier_name} / ${row.item_name ?? row.item_id}`,
          event: 'agreement_expiring',
          status: null,
          note: `Ends ${row.valid_to} (${row.days_left} days)`,
        },
        entity: {
          kind: 'pur_supplier_item',
          id: row.id,
          label: row.supplier_name,
        },
        recipients: {
          permissions: [{ code: 'pur.supplieritem.alerts', branchId: null }],
        },
        dedupeKey: `pur-si-expiring:${row.id}:${row.valid_to}`,
      });
    }

    return expiring.length;
  }

  async markNoResponse(): Promise<number> {
    const result = await this.databaseService.getConnection().raw<{
      rowCount: number | null;
    }>(
      `UPDATE ${APP}.pur_rfq_suppliers rs
          SET email_status = 'no_response'
         FROM ${APP}.pur_rfqs r
        WHERE r.id = rs.rfq_id
          AND r.status = 'sent'
          AND rs.email_status IN ('sent', 'viewed')
          AND rs.responded_at IS NULL
          AND COALESCE(rs.token_expires_at, rs.sent_at + (?::int * INTERVAL '1 day')) < now()`,
      [RFQ_NO_RESPONSE_DAYS],
    );

    return result.rowCount ?? 0;
  }

  private async safely(
    name: string,
    job: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await job();
    } catch (error) {
      this.logger.error(`PUR job "${name}" failed: ${String(error)}`);
    }
  }
}
