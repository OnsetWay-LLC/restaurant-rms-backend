import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { SalAlertsService } from '../common/sal-alerts.service';
import { SalIdempotencyService } from '../common/sal-idempotency.service';
import { todayYmd } from '../common/sal-money';
import { ContractsService } from '../contracts/contracts.service';
import type { BillingJobResult } from '../contracts/contracts.service';
import { DocumentsService } from '../documents/documents.service';
import { InvoiceBalanceService } from '../invoices/invoice-balance.service';
import { PriceAgreementsService } from '../pricing/price-agreements.service';
import { APP } from '../sales.constants';

const TICK_MS = 15 * 60 * 1000;

export interface DailyJobResult {
  invoices_refreshed: number;
  overdue_alerts: number;
  promise_reminders: number;
  contracts: BillingJobResult;
  quotes_expired: number;
  price_agreements_expired: number;
}

export interface OverdueRow {
  id: string;
  invoice_no: string;
  customer_id: string;
  branch_id: string;
  due_date: string;
  balance: string;
  collector: string | null;
}

export interface PromiseRow {
  id: string;
  invoice_id: string;
  promised_pay_date: string;
  performed_by: string;
  customer_id: string;
  branch_id: string;
  invoice_no: string;
}

/*
 * The daily SAL jobs run from a plain timer (no queue, as in CRM): invoice
 * statuses and aging buckets, overdue alerts, promise-to-pay reminders,
 * monthly contract billing, expiry of quotes and price agreements.
 */
@Injectable()
export class SalJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(SalJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private lastDaily = '';
  private running = false;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly balances: InvoiceBalanceService,
    private readonly alerts: SalAlertsService,
    private readonly contracts: ContractsService,
    private readonly documents: DocumentsService,
    private readonly prices: PriceAgreementsService,
    private readonly idem: SalIdempotencyService,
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
    const today = todayYmd();

    if (this.lastDaily === today || this.running) return;

    try {
      await this.runDaily();
      this.lastDaily = today;
    } catch (error: unknown) {
      this.logger.error(
        `SAL daily job failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  }

  async runDaily(): Promise<DailyJobResult> {
    this.running = true;

    try {
      const db = this.databaseService.getConnection();
      const refreshed = await this.balances.refresh(db, null);
      const overdue = await this.overdueAlerts(db);
      const promises = await this.promiseReminders(db);
      const contracts = await this.contracts.billDueContracts();
      const quotes = await this.documents.expireQuotes();
      const agreements = await this.prices.expireOld();

      await this.idem.prune();

      return {
        invoices_refreshed: refreshed,
        overdue_alerts: overdue,
        promise_reminders: promises,
        contracts,
        quotes_expired: quotes,
        price_agreements_expired: agreements,
      };
    } finally {
      this.running = false;
    }
  }

  private async overdueAlerts(db: Knex): Promise<number> {
    const rows = await db('sal_invoices as i')
      .withSchema(APP)
      .join('sal_customers as c', 'c.id', 'i.customer_id')
      .where('i.status', 'posted')
      .andWhere('i.collection_status', 'overdue')
      .select<OverdueRow[]>(
        'i.id',
        'i.invoice_no',
        'i.customer_id',
        'i.branch_id',
        'i.due_date',
        db.raw(
          'CAST(i.total_amount - i.paid_amount - i.credited_amount - i.written_off_amount AS text) AS balance',
        ),
        db.raw(
          'COALESCE(i.collector_user_id, c.collector_user_id) AS collector',
        ),
      );
    let raised = 0;

    for (const row of rows) {
      const made = await this.alerts.raise({
        alertType: 'invoice_overdue',
        severity: 'warning',
        customerId: row.customer_id,
        branchId: row.branch_id,
        refType: 'sal_invoice',
        refId: row.id,
        message: `Invoice ${row.invoice_no} is overdue (balance ${row.balance}).`,
        assignedUserId: row.collector,
        dedupeKey: `overdue:${row.id}`,
      });

      if (made) raised += 1;
    }

    return raised;
  }

  /* a promise to pay that is due today or missed */
  private async promiseReminders(db: Knex): Promise<number> {
    const rows = await db('sal_collection_activities as a')
      .withSchema(APP)
      .join('sal_invoices as i', 'i.id', 'a.invoice_id')
      .where('a.activity_type', 'promise_to_pay')
      .whereNull('a.reminder_sent_at')
      .andWhere('a.promised_pay_date', '<=', todayYmd())
      .andWhere('i.status', 'posted')
      .select<PromiseRow[]>(
        'a.id',
        'a.invoice_id',
        'a.promised_pay_date',
        'a.performed_by',
        'i.customer_id',
        'i.branch_id',
        'i.invoice_no',
      );
    let sent = 0;

    for (const row of rows) {
      const open = await db('sal_invoices')
        .withSchema(APP)
        .where({ id: row.invoice_id })
        .whereRaw(
          'total_amount - paid_amount - credited_amount - written_off_amount > 0',
        )
        .select<{ id: string }[]>('id')
        .first();

      if (open) {
        await this.alerts.raise({
          alertType: 'promise_to_pay_due',
          severity: 'info',
          customerId: row.customer_id,
          branchId: row.branch_id,
          refType: 'sal_invoice',
          refId: row.invoice_id,
          message: `The customer promised to pay invoice ${row.invoice_no} on ${row.promised_pay_date}.`,
          assignedUserId: row.performed_by,
          dedupeKey: `promise:${row.id}`,
        });
        sent += 1;
      }

      await db('sal_collection_activities')
        .withSchema(APP)
        .where({ id: row.id })
        .update({ reminder_sent_at: db.fn.now() });
    }

    return sent;
  }
}
