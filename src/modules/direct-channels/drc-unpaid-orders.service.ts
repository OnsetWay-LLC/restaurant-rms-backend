import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';
import { GlueSettingsService } from '../glue/glue-settings.service';
import { PayIntentsService } from '../payments/intents/pay-intents.service';
import type { IntentRow } from '../payments/payments.types';

import { APP, errorMessage } from './drc.constants';

const ALL_BRANCHES: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};
const TICK_MS = 60_000;
const BATCH = 100;
/* the provider may still take money in these states: never cancel the order under it */
const MONEY_MAY_MOVE = ['processing', 'authorized', 'succeeded'];
/* these can still be cancelled at the provider */
const CANCELLABLE = [
  'requires_payment_method',
  'requires_confirmation',
  'requires_action',
];

export interface ExpireUnpaidResult {
  enabled: boolean;
  timeout_minutes: number;
  checked: number;
  cancelled: number;
  skipped: { order_id: string; order_no: string; reason: string }[];
}

interface DueRow {
  id: string;
  order_no: string;
  status: string;
}

/*
 * Z1_GLUE: online orders that stay unpaid are cancelled. An order created
 * with the provider SDK waits as `pending_payment` (or `payment_failed` after
 * a declined attempt); when glue_settings.drc_unpaid_auto_cancel is ON and it
 * is older than drc_unpaid_timeout_minutes (5-1440, default 30) it becomes
 * `cancelled` with cancel_reason "Payment timeout (auto)". The payment intent
 * is cancelled at the provider first; if the provider says money may be moving
 * (processing / authorized / succeeded) or refuses the cancel, the order is
 * left alone and reported as skipped (the intent listener settles it). The
 * customer gets the usual status push (the status-change job sees `cancelled`).
 * A 60 s timer runs it; DRC_JOBS_DISABLED=true stops the timer, the manual
 * endpoint still works.
 */
@Injectable()
export class DrcUnpaidOrdersService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(DrcUnpaidOrdersService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly glue: GlueSettingsService,
    private readonly intents: PayIntentsService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.DRC_JOBS_DISABLED === 'true') return;

    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);

    this.timer = null;
  }

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async tick(): Promise<void> {
    if (this.running) return;

    this.running = true;

    try {
      const result = await this.expireDue();

      if (result.cancelled > 0)
        this.logger.log(
          `${result.cancelled} unpaid online order(s) cancelled by the timeout.`,
        );
    } catch (error) {
      this.logger.warn(`Unpaid-order job failed: ${errorMessage(error)}`);
    } finally {
      this.running = false;
    }
  }

  /* `force` runs it even when the switch is off (manual call by a manager) */
  async expireDue(force = false): Promise<ExpireUnpaidResult> {
    const settings = await this.glue.get(true);
    const result: ExpireUnpaidResult = {
      enabled: settings.drc_unpaid_auto_cancel,
      timeout_minutes: settings.drc_unpaid_timeout_minutes,
      checked: 0,
      cancelled: 0,
      skipped: [],
    };

    if (!settings.drc_unpaid_auto_cancel && !force) return result;

    const cutoff = new Date(
      Date.now() - settings.drc_unpaid_timeout_minutes * 60_000,
    );
    const due = await this.db()('drc_orders')
      .withSchema(APP)
      .whereIn('status', ['pending_payment', 'payment_failed'])
      .whereIn('payment_status', ['pending', 'failed'])
      .whereNull('pos_order_id')
      .where('created_at', '<', cutoff)
      .orderBy('created_at', 'asc')
      .limit(BATCH)
      .select<DueRow[]>('id', 'order_no', 'status');

    result.checked = due.length;

    for (const order of due) {
      const reason = await this.cancelOne(order);

      if (reason === null) result.cancelled += 1;
      else
        result.skipped.push({
          order_id: order.id,
          order_no: order.order_no,
          reason,
        });
    }

    return result;
  }

  /* null = cancelled, otherwise why it was left alone */
  private async cancelOne(order: DueRow): Promise<string | null> {
    const intent = await this.db()('pay_intents')
      .withSchema(APP)
      .where({ source_type: 'drc_order', source_id: order.id })
      .orderBy('created_at', 'desc')
      .select<IntentRow[]>('*')
      .first();

    if (intent) {
      if (MONEY_MAY_MOVE.includes(intent.status))
        return `payment_${intent.status}`;

      if (CANCELLABLE.includes(intent.status)) {
        try {
          await this.intents.cancel(intent.id, {}, ALL_BRANCHES);
        } catch (error) {
          this.logger.warn(
            `Order ${order.order_no}: the payment intent could not be cancelled (${errorMessage(error)}).`,
          );

          return 'intent_cancel_failed';
        }
      }
    }

    const changed = await this.db()('drc_orders')
      .withSchema(APP)
      .where({ id: order.id })
      .whereIn('status', ['pending_payment', 'payment_failed'])
      .whereIn('payment_status', ['pending', 'failed'])
      .update({
        status: 'cancelled',
        cancelled_at: new Date(),
        cancel_reason: 'Payment timeout (auto)',
        updated_at: new Date(),
      });

    return changed > 0 ? null : 'changed_meanwhile';
  }
}
