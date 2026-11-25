import { Injectable, Logger, NotFoundException } from '@nestjs/common';

import { DatabaseService } from '../../../../database/database.service';
import { QrSettingsService } from '../qr-settings.service';
import { APP, errorMessage } from '../qr.constants';

import { KioskCardService } from './kiosk-card.service';
import type { CardRefundResult, CardSaleResult } from './kiosk-card.types';
import { LATE_CHECK_MINUTES, MAX_REFUND_ATTEMPTS } from './kiosk.constants';
import type { KioskOrderRow } from './kiosk.constants';

const SWEEP_LIMIT = 20;

/*
 * X1_REMAINING - the kiosk card race.
 *
 * A card order can be cancelled (customer, staff, timeout) while the terminal
 * is about to approve it. If the approval arrives AFTER the cancel, the card
 * was charged for an order nobody will cook. This service closes that hole:
 *
 *   detect   the approval comes (a) from the terminal bridge through
 *            POST /pos/kiosk/orders/:id/card-result, (b) from a status poll
 *            that finds the claim lost (approve() on a cancelled order) or
 *            (c) from the sweep, which keeps asking the provider about a
 *            cancelled card order for LATE_CHECK_MINUTES.
 *   act      the sale is claimed once (refund_status = pending) and the
 *            provider is asked to void / refund it (card_refund endpoint of the
 *            connector, or the mock). Success = refunded. A provider that cannot
 *            refund by API = manual_required; an error is retried by the sweep
 *            up to MAX_REFUND_ATTEMPTS times, then manual_required.
 *   flag     manual_required sets pos_error so the manager sees it in the
 *            kiosk order list (GET /pos/kiosk/orders?refund_status=manual_required)
 *            and marks it resolved after refunding at the terminal.
 *   log      every step is a warning / error in the application log.
 */
@Injectable()
export class KioskRefundService {
  private readonly logger = new Logger(KioskRefundService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: QrSettingsService,
    private readonly card: KioskCardService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private async reload(id: string): Promise<KioskOrderRow> {
    const row = await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ id })
      .select<KioskOrderRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'KIOSK_ORDER_NOT_FOUND',
        message: 'The kiosk order was not found.',
      });
    }

    return row;
  }

  /* the claim of an approval on a non-awaiting order was lost: if the order is cancelled, refund it */
  async onLostClaim(
    id: string,
    txnRef: string | null,
    authCode: string | null,
    source: string,
  ): Promise<void> {
    const row = await this.reload(id);

    if (row.status === 'cancelled' && row.payment_method === 'card') {
      await this.lateApproval(row, txnRef, authCode, source);
    }
  }

  /* claims the late approval once, then starts the refund */
  async lateApproval(
    row: KioskOrderRow,
    txnRef: string | null,
    authCode: string | null,
    source: string,
  ): Promise<void> {
    const now = new Date();
    const claimed = await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ id: row.id, status: 'cancelled' })
      .whereNull('refund_status')
      .update({
        refund_status: 'pending',
        late_approval_at: now,
        card_txn_ref: txnRef ?? row.card_txn_ref,
        card_auth_code: authCode ?? row.card_auth_code,
        refund_note: `card approved after the order was cancelled (${source})`,
        refund_updated_at: now,
        updated_at: now,
      })
      .returning<{ id: string }[]>('id');

    if (claimed.length === 0) return;

    this.logger.warn(
      `Kiosk order ${row.id}: the card was approved after the order was cancelled (${source}). Refund started.`,
    );
    await this.attempt(await this.reload(row.id));
  }

  /* one refund try; decides refunded / manual_required / failed */
  async attempt(row: KioskOrderRow): Promise<void> {
    const settings = await this.settings.get(row.branch_id);
    let result: CardRefundResult;

    try {
      result = await this.card.provider(settings).refund(settings, {
        ref: row.card_ref ?? '',
        reference: row.id,
        amount: row.amount ?? '0',
        currency: row.currency_code ?? '',
        txn_ref: row.card_txn_ref,
      });
    } catch (error) {
      result = {
        state: 'failed',
        ref: null,
        reason: errorMessage(error).slice(0, 200),
      };
    }

    const attempts = row.refund_attempts + 1;
    const giveUp = result.state === 'failed' && attempts >= MAX_REFUND_ATTEMPTS;
    const status =
      result.state === 'refunded'
        ? 'refunded'
        : result.state === 'manual' || giveUp
          ? 'manual_required'
          : 'failed';
    const note =
      result.state === 'refunded'
        ? 'refunded through the card provider'
        : `${result.state === 'manual' ? 'the provider cannot refund by API' : 'refund failed'}: ${result.reason ?? 'unknown'}`;
    const patch: Record<string, unknown> = {
      refund_status: status,
      refund_ref: result.ref ?? row.refund_ref,
      refund_note: note.slice(0, 300),
      refund_attempts: attempts,
      refund_updated_at: new Date(),
      updated_at: new Date(),
    };

    if (status === 'manual_required') {
      patch.pos_error =
        `CARD_REFUND_REQUIRED: refund ${row.amount ?? ''} ${row.currency_code ?? ''} to the customer at the card terminal (txn ${row.card_txn_ref ?? 'unknown'}), then mark it resolved`.slice(
          0,
          500,
        );
    }

    await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ id: row.id })
      .update(patch);

    if (status === 'refunded') {
      this.logger.warn(`Kiosk order ${row.id}: late card approval refunded.`);
    } else {
      this.logger.error(
        `Kiosk order ${row.id}: late card approval needs attention (${status}): ${note}`,
      );
    }
  }

  /* the job: ask the provider about recently cancelled card orders, and retry failed refunds */
  async sweep(): Promise<void> {
    const watching = await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ status: 'cancelled', payment_method: 'card' })
      .whereNull('refund_status')
      .whereNotNull('card_ref')
      .where('late_check_until', '>', new Date())
      .where((b) => {
        void b
          .whereNull('card_checked_at')
          .orWhere('card_checked_at', '<', new Date(Date.now() - 5_000));
      })
      .orderBy('late_check_until', 'asc')
      .limit(SWEEP_LIMIT)
      .select<KioskOrderRow[]>('*');

    for (const row of watching) {
      try {
        const settings = await this.settings.get(row.branch_id);
        const result: CardSaleResult = await this.card
          .provider(settings)
          .status(settings, row.card_ref ?? '', row.id);

        await this.db()('qr_kiosk_orders')
          .withSchema(APP)
          .where({ id: row.id })
          .update({ card_checked_at: new Date() });

        if (result.state === 'approved') {
          await this.lateApproval(
            row,
            result.txn_ref,
            result.auth_code,
            'late_poll',
          );
        }
      } catch (error) {
        this.logger.warn(
          `late card check of ${row.id}: ${errorMessage(error)}`,
        );
      }
    }

    const retry = await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ refund_status: 'failed' })
      .where('refund_attempts', '<', MAX_REFUND_ATTEMPTS)
      .where('refund_updated_at', '<', new Date(Date.now() - 60_000))
      .orderBy('refund_updated_at', 'asc')
      .limit(SWEEP_LIMIT)
      .select<KioskOrderRow[]>('*');

    for (const row of retry) {
      try {
        await this.attempt(row);
      } catch (error) {
        this.logger.warn(`refund retry of ${row.id}: ${errorMessage(error)}`);
      }
    }
  }

  /* the late-check window starts when a card order is cancelled */
  lateCheckUntil(): Date {
    return new Date(Date.now() + LATE_CHECK_MINUTES * 60_000);
  }
}
