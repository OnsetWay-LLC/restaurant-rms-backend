import { randomUUID } from 'node:crypto';

import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../../auth/authenticated-user.types';
import type { DataScope } from '../../../../auth/authorization/data-scope';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../../database/database.service';
import type { TerminalRow } from '../../terminals/terminals.service';
import { EinvoiceService } from '../../../einvoicing/einvoice.service';
import { QrBillFiguresService } from '../qr-bill-figures.service';
import { QrIdentityService } from '../qr-identity.service';
import { QrMenuService } from '../qr-menu.service';
import { QrSettingsService } from '../qr-settings.service';
import { APP, errorCode, errorMessage, isUnique } from '../qr.constants';
import type { QrSettingsRow } from '../qr.types';

import type {
  CreateKioskOrderDto,
  KioskCardResultDto,
  ListKioskOrdersQueryDto,
  RetryKioskPaymentDto,
  KioskRefundResolveDto,
  UpdateKioskDeviceDto,
} from './dto/kiosk.dto';
import { KioskCardService } from './kiosk-card.service';
import {
  enqueueKioskPrint,
  receiptPrintOf,
  receiptSetup,
} from './kiosk-receipt';
import { trackerTokenOf } from '../qr-tracker-token';
import { KioskRefundService } from './kiosk-refund.service';
import { CardProviderUnavailableError } from './kiosk-card.types';
import type { CardSaleResult } from './kiosk-card.types';
import { KioskPosService } from './kiosk-pos.service';
import type { KioskActor } from './kiosk-pos.service';
import {
  CARD_POLL_GAP_MS,
  CARD_TIMEOUT_MINUTES,
  COUNTER_TIMEOUT_MINUTES,
  MAX_CARD_ATTEMPTS,
} from './kiosk.constants';
import type { KioskOrderRow } from './kiosk.constants';

const SWEEP_LIMIT = 50;
/* after this many failed hand-overs the card money is recorded even if the kitchen send keeps failing */
const FORCE_PAY_AFTER_ATTEMPTS = 5;
const MAX_POS_ATTEMPTS = 30;

function unavailable(reason: string): ConflictException {
  return new ConflictException({
    code: 'KIOSK_PAYMENT_UNAVAILABLE',
    message: 'The card terminal is not available right now.',
    reason,
  });
}

function notFound(): NotFoundException {
  return new NotFoundException({
    code: 'KIOSK_ORDER_NOT_FOUND',
    message: 'The kiosk order was not found.',
  });
}

function notCancellable(status: string): ConflictException {
  return new ConflictException({
    code: 'KIOSK_ORDER_NOT_CANCELLABLE',
    message: `The order is ${status} and can no longer be cancelled here.`,
  });
}

/*
 * Q1 - the self-order kiosk (a touch screen in the restaurant).
 *
 * The kiosk is a POS terminal of kind "kiosk" and proves itself with
 * X-Device-Token. An order is created in the POS at once (confirmed, NOT yet
 * sent to the kitchen) and waits for the money:
 *   card    -> the card terminal provider takes the amount; when it approves,
 *              the order is sent to the kitchen and the card payment is
 *              recorded in the POS (the invoice, stock and accounting follow
 *              the normal POS path);
 *   counter -> the order shows in the POS for the cashier ("pay at counter");
 *              the kiosk becomes "confirmed" when the cashier has paid it.
 * Statuses: awaiting_payment, confirmed, payment_declined, cancelled.
 */
@Injectable()
export class KioskService {
  private readonly logger = new Logger(KioskService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: QrSettingsService,
    private readonly identity: QrIdentityService,
    private readonly menu: QrMenuService,
    private readonly card: KioskCardService,
    private readonly pos: KioskPosService,
    private readonly refunds: KioskRefundService,
    private readonly einvoice: EinvoiceService,
    private readonly figures: QrBillFiguresService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------- views ---------- */

  view(row: KioskOrderRow) {
    return {
      id: row.id,
      order_no: row.daily_no !== null ? String(row.daily_no) : null,
      status: row.status,
      payment: row.payment_method,
      order_type: row.order_type,
      name: row.customer_name,
      total: row.amount,
      currency_code: row.currency_code,
      decline_reason: row.decline_reason,
      attempts: row.card_attempts,
      can_retry:
        row.status === 'payment_declined' &&
        row.payment_method === 'card' &&
        row.card_attempts < MAX_CARD_ATTEMPTS,
      card_brand: row.card_brand ?? null,
      card_last4: row.card_last4 ?? null,
      created_at: row.created_at,
    };
  }

  /* the view plus the public status-page token of the POS order (for the receipt QR) */
  private async present(row: KioskOrderRow) {
    /* C8: the token is made on first sight so the very first reply already carries it */
    const trackerToken = row.pos_order_id
      ? await trackerTokenOf(this.db(), row.pos_order_id, {
          branchId: row.branch_id,
        })
      : null;

    return {
      ...this.view(row),
      ...(await this.figuresOf(row)),
      tracker_token: trackerToken,
      receipt_print: await receiptPrintOf(
        this.db(),
        row.id,
        row.status,
        row.payment_method,
      ),
      ...(row.status === 'confirmed'
        ? { einvoice: await this.einvoiceOf(row) }
        : {}),
    };
  }

  /* T1: subtotal / service / tax / total; before payment from the order, after payment from the invoice */
  private async figuresOf(row: KioskOrderRow) {
    const f = row.pos_order_id
      ? await this.figures.forOrder(row.pos_order_id).catch(() => null)
      : null;

    return {
      subtotal: f?.subtotal ?? null,
      discount_total: f?.discount_total ?? null,
      service_charge: f?.service_charge ?? null,
      sales_tax: f?.sales_tax ?? null,
      special_tax: f?.special_tax ?? null,
      tip_total: f?.tip_total ?? null,
      price_includes_tax: f?.price_includes_tax ?? null,
      tax_breakdown: f?.tax_breakdown ?? [],
    };
  }

  /* D10: the e-invoice QR of a paid kiosk sale (the POS invoice of its order); never an invented QR */
  private async einvoiceOf(row: KioskOrderRow) {
    try {
      const order = row.pos_order_id
        ? await this.db()('pos_orders')
            .withSchema(APP)
            .where({ id: row.pos_order_id })
            .select<{ invoice_id: string | null }[]>('invoice_id')
            .first()
        : undefined;

      if (!order?.invoice_id) return { enabled: false };

      const view = await this.einvoice.viewFor('pos_invoice', order.invoice_id);

      return view.enabled
        ? {
            enabled: true,
            qr_payload: view.qr_payload,
            is_placeholder: view.is_placeholder,
            status: view.status,
          }
        : { enabled: false };
    } catch {
      return { enabled: false };
    }
  }

  private async reload(id: string): Promise<KioskOrderRow> {
    const row = await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ id })
      .select<KioskOrderRow[]>('*')
      .first();

    if (!row) throw notFound();

    return row;
  }

  private async load(terminalId: string, id: string): Promise<KioskOrderRow> {
    const row = await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ id, terminal_id: terminalId })
      .select<KioskOrderRow[]>('*')
      .first();

    if (!row) throw notFound();

    return row;
  }

  private actorOf(row: KioskOrderRow): KioskActor | null {
    if (!row.pos_user_id) return null;

    return {
      terminalId: row.pos_terminal_id ?? row.terminal_id,
      userId: row.pos_user_id,
    };
  }

  /* ---------- setup ---------- */

  async setup(terminal: TerminalRow) {
    const branch = await this.db()('branches')
      .withSchema(APP)
      .where({ id: terminal.branch_id })
      .select<{ code: string; name: string; currency_code: string }[]>(
        'code',
        'name',
        'currency_code',
      )
      .first();

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    const settings = await this.settings.get(terminal.branch_id);
    const [identity, menu, cardAvailable] = await Promise.all([
      this.identity.get(),
      this.menu.menu(terminal.branch_id, 'kiosk'),
      this.card.isAvailable(settings),
    ]);

    return {
      branch_code: branch.code,
      branch_name: branch.name,
      restaurant_name: identity.restaurant_name,
      branding: identity.branding,
      currency_code: branch.currency_code,
      terminal: {
        id: terminal.id,
        code: terminal.terminal_code,
        name: terminal.name,
      },
      payments: settings.kiosk_payments,
      card_available: cardAvailable,
      idle_seconds: settings.kiosk_idle_seconds,
      kiosk_welcome_text: settings.kiosk_welcome_text ?? null,
      kiosk_start_label: settings.kiosk_start_label ?? null,
      receipt: await receiptSetup(this.db(), terminal.branch_id, terminal.id),
      menu,
    };
  }

  /* ---------- create ---------- */

  async createOrder(
    terminal: TerminalRow,
    dto: CreateKioskOrderDto,
    idempotencyKey: string | undefined,
  ) {
    const lines = dto.lines ?? [];

    if (lines.length === 0) {
      throw new UnprocessableEntityException({
        code: 'KIOSK_CART_EMPTY',
        message: 'The cart is empty.',
      });
    }

    const settings = await this.settings.get(terminal.branch_id);

    if (!settings.kiosk_payments.includes(dto.payment)) {
      throw new UnprocessableEntityException({
        code: 'KIOSK_PAYMENT_METHOD_NOT_ALLOWED',
        message: 'This payment method is not enabled on the kiosk.',
        allowed: settings.kiosk_payments,
      });
    }

    if (idempotencyKey) {
      const existing = await this.db()('qr_kiosk_orders')
        .withSchema(APP)
        .where({ terminal_id: terminal.id, idempotency_key: idempotencyKey })
        .select<KioskOrderRow[]>('*')
        .first();

      if (existing) return this.present(await this.refresh(existing));
    }

    if (dto.payment === 'card' && !(await this.card.isAvailable(settings))) {
      throw unavailable('provider_not_ready');
    }

    const actor = await this.pos.resolveActor(
      terminal.branch_id,
      terminal.id,
      settings,
    );
    const id = randomUUID();
    const name = dto.name?.trim() ?? '';
    const pos = await this.pos.createOrder(actor, {
      orderType: dto.order_type,
      notes: `KIOSK ${terminal.terminal_code}${name ? ` | ${name}` : ''}${
        dto.payment === 'counter' ? ' | PAY AT COUNTER' : ''
      }`,
      clientId: `kiosk-${id}`,
      lines,
    });
    let row: KioskOrderRow;

    try {
      [row] = await this.db()('qr_kiosk_orders')
        .withSchema(APP)
        .insert({
          id,
          branch_id: terminal.branch_id,
          terminal_id: terminal.id,
          pos_order_id: pos.id,
          pos_terminal_id: actor.terminalId,
          pos_user_id: actor.userId,
          daily_no: pos.daily_no,
          order_type: dto.order_type,
          customer_name: name || null,
          payment_method: dto.payment,
          status: 'awaiting_payment',
          amount: pos.amount,
          currency_code: pos.currency_code,
          card_provider:
            dto.payment === 'card' ? settings.kiosk_card_provider : null,
          card_attempts: dto.payment === 'card' ? 1 : 0,
          lines: JSON.stringify(lines),
          idempotency_key: idempotencyKey ?? null,
        })
        .returning<KioskOrderRow[]>('*');
    } catch (error) {
      await this.pos.cancelQuietly(pos.id, actor, 'kiosk order not saved');

      if (isUnique(error) && idempotencyKey) {
        const raced = await this.db()('qr_kiosk_orders')
          .withSchema(APP)
          .where({ terminal_id: terminal.id, idempotency_key: idempotencyKey })
          .select<KioskOrderRow[]>('*')
          .first();

        if (raced) return this.present(raced);
      }

      throw error;
    }

    if (dto.payment === 'card') {
      try {
        row = await this.startCard(row, settings, terminal.card_device_ref);
      } catch (error) {
        if (error instanceof CardProviderUnavailableError) {
          await this.abort(row, 'payment_unavailable');

          throw unavailable(error.message.slice(0, 200));
        }

        throw error;
      }
    }

    if (dto.payment === 'counter') {
      await enqueueKioskPrint(this.db(), row, 'ticket');
    }

    return this.present(row);
  }

  /* ---------- card ---------- */

  private async startCard(
    row: KioskOrderRow,
    settings: QrSettingsRow,
    deviceRef: string | null,
  ): Promise<KioskOrderRow> {
    const result = await this.card.provider(settings).start(settings, {
      reference: row.id,
      amount: row.amount ?? '0',
      currency: row.currency_code ?? '',
      deviceRef,
      branchId: row.branch_id,
      attempt: row.card_attempts,
    });

    return this.applyCardResult(row, result);
  }

  private async applyCardResult(
    row: KioskOrderRow,
    result: CardSaleResult,
  ): Promise<KioskOrderRow> {
    await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ id: row.id })
      .update({
        card_ref: result.ref,
        card_txn_ref: result.txn_ref ?? row.card_txn_ref,
        card_auth_code: result.auth_code ?? row.card_auth_code,
        card_checked_at: new Date(),
        updated_at: new Date(),
      });

    if (result.state === 'approved') {
      await this.approve(row.id, result.txn_ref, result.auth_code);
    } else if (result.state === 'declined') {
      await this.decline(row.id, result.reason ?? 'declined');
    } else if (result.state === 'cancelled') {
      await this.decline(row.id, result.reason ?? 'cancelled_on_terminal');
    }

    return this.reload(row.id);
  }

  /* the card money is taken: claim the order once, then do the POS work */
  private async approve(
    id: string,
    txnRef: string | null,
    authCode: string | null,
    card?: { brand?: string; last4?: string },
  ): Promise<void> {
    const now = new Date();
    const patch: Record<string, unknown> = {
      status: 'confirmed',
      paid_at: now,
      decline_reason: null,
      updated_at: now,
    };

    if (txnRef) patch.card_txn_ref = txnRef;
    if (authCode) patch.card_auth_code = authCode;
    if (card?.brand) patch.card_brand = card.brand;
    if (card?.last4) patch.card_last4 = card.last4;

    const claimed = await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ id, status: 'awaiting_payment' })
      .update(patch)
      .returning<{ id: string }[]>('id');

    if (claimed.length === 0) {
      /* X1_REMAINING: the order was cancelled meanwhile: the money must go back */
      await this.refunds.onLostClaim(
        id,
        txnRef,
        authCode,
        'approval_after_cancel',
      );

      return;
    }

    const confirmed = await this.reload(id);

    await this.finishPos(confirmed);
    await enqueueKioskPrint(this.db(), confirmed, 'receipt');
  }

  private async decline(id: string, reason: string): Promise<void> {
    await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ id, status: 'awaiting_payment' })
      .update({
        status: 'payment_declined',
        decline_reason: reason.slice(0, 100),
        updated_at: new Date(),
      });
  }

  /*
   * After an approved card: send the order to the kitchen, then record the card
   * payment in the POS. Safe to repeat (the job retries failures): the kitchen
   * send treats "nothing to send" as done and the payment carries a client id.
   */
  async finishPos(row: KioskOrderRow): Promise<void> {
    const actor = this.actorOf(row);

    if (row.payment_method !== 'card' || !row.pos_order_id || !actor) return;
    if (row.status !== 'confirmed') return;

    const errors: string[] = [];
    let kitchenDone = row.kitchen_sent_at !== null;
    const posOrderId = row.pos_order_id;

    if (!kitchenDone) {
      try {
        await this.pos.sendToKitchen(posOrderId, actor);
        kitchenDone = true;
      } catch (error) {
        if (errorCode(error) === 'POS_NOTHING_TO_SEND') {
          kitchenDone = true;
        } else {
          errors.push(`kitchen ${errorCode(error)}: ${errorMessage(error)}`);
        }
      }

      if (kitchenDone) {
        await this.db()('qr_kiosk_orders')
          .withSchema(APP)
          .where({ id: row.id })
          .update({ kitchen_sent_at: new Date() });
      }
    }

    const mayPay = kitchenDone || row.pos_attempts >= FORCE_PAY_AFTER_ATTEMPTS;

    if (!row.payment_recorded_at && mayPay) {
      try {
        await this.pos.recordCardPayment(posOrderId, actor, {
          amount: row.amount ?? '0',
          reference:
            row.card_txn_ref ??
            row.card_auth_code ??
            `KIOSK-${row.daily_no ?? row.id.slice(0, 8)}`,
          clientId: `kiosk-pay-${row.id}`,
        });
        await this.db()('qr_kiosk_orders')
          .withSchema(APP)
          .where({ id: row.id })
          .update({ payment_recorded_at: new Date() });
      } catch (error) {
        errors.push(`payment ${errorCode(error)}: ${errorMessage(error)}`);
      }
    }

    if (errors.length > 0) {
      this.logger.warn(
        `kiosk order ${row.id} POS hand-over: ${errors.join(' | ')}`,
      );

      await this.db()('qr_kiosk_orders')
        .withSchema(APP)
        .where({ id: row.id })
        .update({
          pos_error: errors.join(' | ').slice(0, 500),
          pos_attempts: this.db().raw('pos_attempts + 1'),
          updated_at: new Date(),
        });
    } else if (row.pos_error) {
      await this.db()('qr_kiosk_orders')
        .withSchema(APP)
        .where({ id: row.id })
        .update({ pos_error: null, updated_at: new Date() });
    }
  }

  /* asks the card terminal where the sale stands (never throws for an unreachable terminal) */
  private async pollCard(row: KioskOrderRow): Promise<KioskOrderRow> {
    if (!row.card_ref) return row;

    const settings = await this.settings.get(row.branch_id);

    try {
      const result = await this.card
        .provider(settings)
        .status(settings, row.card_ref, row.id);

      return await this.applyCardResult(row, result);
    } catch (error) {
      if (!(error instanceof CardProviderUnavailableError)) throw error;

      this.logger.warn(`card status of ${row.id}: ${error.message}`);
      await this.db()('qr_kiosk_orders')
        .withSchema(APP)
        .where({ id: row.id })
        .update({ card_checked_at: new Date() });

      return this.reload(row.id);
    }
  }

  /* ---------- state sync (kiosk polling + job) ---------- */

  private timedOut(row: KioskOrderRow, minutes: number): boolean {
    return Date.now() - row.attempt_started_at.getTime() > minutes * 60_000;
  }

  async refresh(row: KioskOrderRow): Promise<KioskOrderRow> {
    if (row.status !== 'awaiting_payment') return row;

    if (row.payment_method === 'card') {
      const due =
        !row.card_checked_at ||
        Date.now() - row.card_checked_at.getTime() >= CARD_POLL_GAP_MS;
      let current = row;

      if (due) current = await this.pollCard(row);

      if (
        current.status === 'awaiting_payment' &&
        this.timedOut(current, CARD_TIMEOUT_MINUTES)
      ) {
        await this.cancelRow(current, 'timeout');

        return this.reload(current.id);
      }

      return current;
    }

    return this.syncCounter(row);
  }

  private async syncCounter(row: KioskOrderRow): Promise<KioskOrderRow> {
    if (!row.pos_order_id) return row;

    const state = await this.pos.state(row.pos_order_id);

    if (state && ['paid', 'closed'].includes(state.status)) {
      const now = new Date();

      await this.db()('qr_kiosk_orders')
        .withSchema(APP)
        .where({ id: row.id, status: 'awaiting_payment' })
        .update({
          status: 'confirmed',
          paid_at: now,
          payment_recorded_at: now,
          updated_at: now,
        });

      return this.reload(row.id);
    }

    if (state && ['cancelled', 'voided', 'refunded'].includes(state.status)) {
      await this.db()('qr_kiosk_orders')
        .withSchema(APP)
        .where({ id: row.id, status: 'awaiting_payment' })
        .update({
          status: 'cancelled',
          cancel_reason: 'cancelled_at_pos',
          updated_at: new Date(),
        });

      return this.reload(row.id);
    }

    const actor = this.actorOf(row);

    if (
      state &&
      actor &&
      this.timedOut(row, COUNTER_TIMEOUT_MINUTES) &&
      (await this.pos.cancelQuietly(
        row.pos_order_id,
        actor,
        'kiosk counter order not paid in time',
      ))
    ) {
      await this.db()('qr_kiosk_orders')
        .withSchema(APP)
        .where({ id: row.id, status: 'awaiting_payment' })
        .update({
          status: 'cancelled',
          cancel_reason: 'timeout',
          updated_at: new Date(),
        });

      return this.reload(row.id);
    }

    return row;
  }

  /* ---------- customer actions ---------- */

  async getOrder(terminal: TerminalRow, id: string) {
    return this.present(await this.refresh(await this.load(terminal.id, id)));
  }

  /* cancels the order and cleans up the card sale and the POS order (best effort) */
  private async cancelRow(
    row: KioskOrderRow,
    reason: string,
  ): Promise<boolean> {
    const claimed = await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ id: row.id })
      .whereIn('status', ['awaiting_payment', 'payment_declined'])
      .update({
        status: 'cancelled',
        cancel_reason: reason.slice(0, 100),
        updated_at: new Date(),
        /* X1_REMAINING: keep asking the terminal for a while whether it approved in the meantime */
        ...(row.payment_method === 'card' && row.card_ref
          ? { late_check_until: this.refunds.lateCheckUntil() }
          : {}),
      })
      .returning<{ id: string }[]>('id');

    if (claimed.length === 0) return false;

    await this.cleanup(row, reason);

    return true;
  }

  private async cleanup(row: KioskOrderRow, reason: string): Promise<void> {
    if (row.payment_method === 'card' && row.card_ref) {
      const settings = await this.settings.get(row.branch_id);

      try {
        await this.card
          .provider(settings)
          .cancel(settings, row.card_ref, row.id);
      } catch (error) {
        this.logger.warn(`card cancel of ${row.id}: ${errorMessage(error)}`);
      }
    }

    const actor = this.actorOf(row);

    if (row.pos_order_id && actor) {
      const done = await this.pos.cancelQuietly(
        row.pos_order_id,
        actor,
        `kiosk order cancelled (${reason})`,
      );

      if (!done) {
        await this.db()('qr_kiosk_orders')
          .withSchema(APP)
          .where({ id: row.id })
          .update({
            pos_error: 'POS_CANCEL_FAILED: cancel the POS order by hand',
          });
      }
    }
  }

  private async abort(row: KioskOrderRow, reason: string): Promise<void> {
    await this.cancelRow(row, reason);
  }

  async cancel(terminal: TerminalRow, id: string) {
    let row = await this.load(terminal.id, id);

    if (row.status === 'cancelled') return this.present(row);

    if (!['awaiting_payment', 'payment_declined'].includes(row.status)) {
      throw notCancellable(row.status);
    }

    /* the customer may have tapped the card a moment ago */
    if (row.status === 'awaiting_payment' && row.payment_method === 'card') {
      row = await this.pollCard(row);

      if (row.status === 'confirmed') throw notCancellable(row.status);
    }

    if (row.payment_method === 'counter') {
      const actor = this.actorOf(row);

      if (row.pos_order_id && actor) {
        const done = await this.pos.cancelQuietly(
          row.pos_order_id,
          actor,
          'kiosk order cancelled by the customer',
        );

        if (!done) throw notCancellable('in preparation or paid');
      }

      await this.db()('qr_kiosk_orders')
        .withSchema(APP)
        .where({ id: row.id })
        .whereIn('status', ['awaiting_payment', 'payment_declined'])
        .update({
          status: 'cancelled',
          cancel_reason: 'cancelled_by_customer',
          updated_at: new Date(),
        });

      return this.present(await this.reload(row.id));
    }

    const claimed = await this.cancelRow(row, 'cancelled_by_customer');
    const after = await this.reload(row.id);

    if (!claimed && after.status !== 'cancelled') {
      throw notCancellable(after.status);
    }

    return this.present(after);
  }

  async retryPayment(
    terminal: TerminalRow,
    id: string,
    dto: RetryKioskPaymentDto,
  ) {
    const row = await this.load(terminal.id, id);
    const settings = await this.settings.get(row.branch_id);
    const wanted = dto.payment ?? 'card';

    if (row.status !== 'payment_declined' || row.payment_method !== 'card') {
      throw new ConflictException({
        code: 'KIOSK_ORDER_NOT_RETRYABLE',
        message: 'Only a declined card payment can be retried.',
      });
    }

    if (!settings.kiosk_payments.includes(wanted)) {
      throw new UnprocessableEntityException({
        code: 'KIOSK_PAYMENT_METHOD_NOT_ALLOWED',
        message: 'This payment method is not enabled on the kiosk.',
        allowed: settings.kiosk_payments,
      });
    }

    if (wanted === 'counter') {
      await this.db()('qr_kiosk_orders')
        .withSchema(APP)
        .where({ id: row.id, status: 'payment_declined' })
        .update({
          payment_method: 'counter',
          status: 'awaiting_payment',
          attempt_started_at: new Date(),
          updated_at: new Date(),
        });

      const asCounter = await this.reload(row.id);

      await enqueueKioskPrint(this.db(), asCounter, 'ticket');

      return this.present(asCounter);
    }

    if (row.card_attempts >= MAX_CARD_ATTEMPTS) {
      throw new UnprocessableEntityException({
        code: 'KIOSK_RETRY_LIMIT',
        message: `The card was declined ${MAX_CARD_ATTEMPTS} times.`,
      });
    }

    if (!(await this.card.isAvailable(settings))) {
      throw unavailable('provider_not_ready');
    }

    const claimed = await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ id: row.id, status: 'payment_declined' })
      .update({
        status: 'awaiting_payment',
        decline_reason: null,
        card_attempts: this.db().raw('card_attempts + 1'),
        card_ref: null,
        card_checked_at: null,
        attempt_started_at: new Date(),
        updated_at: new Date(),
      })
      .returning<{ id: string }[]>('id');

    if (claimed.length === 0) {
      throw new ConflictException({
        code: 'KIOSK_ORDER_NOT_RETRYABLE',
        message: 'The order was already retried.',
      });
    }

    let fresh = await this.reload(row.id);

    try {
      fresh = await this.startCard(fresh, settings, terminal.card_device_ref);
    } catch (error) {
      if (error instanceof CardProviderUnavailableError) {
        /* the order stays declined so the customer can choose again */
        await this.db()('qr_kiosk_orders')
          .withSchema(APP)
          .where({ id: row.id, status: 'awaiting_payment' })
          .update({
            status: 'payment_declined',
            decline_reason: 'terminal_unavailable',
            updated_at: new Date(),
          });

        throw unavailable(error.message.slice(0, 200));
      }

      throw error;
    }

    return this.present(fresh);
  }

  /* ---------- staff ---------- */

  private assertPermission(
    user: AuthenticatedUserContext,
    permission: string,
    branchId: string,
  ): void {
    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        permission,
        branchId,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot do this on the kiosk in this branch.',
      });
    }
  }

  async list(
    query: ListKioskOrdersQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, query.branch_id);
    this.assertPermission(user, 'pos.kiosk.view', query.branch_id);

    const builder = this.db()('qr_kiosk_orders as k')
      .withSchema(APP)
      .join('pos_terminals as t', 't.id', 'k.terminal_id')
      .where('k.branch_id', query.branch_id);

    applyBranchScope(builder, 'k.branch_id', scope);

    if (query.status) void builder.where('k.status', query.status);
    if (query.refund_status === 'any')
      void builder.whereNotNull('k.refund_status');
    else if (query.refund_status)
      void builder.where('k.refund_status', query.refund_status);

    const rows = await builder
      .orderBy('k.created_at', 'desc')
      .limit(query.limit ?? 50)
      .select<(KioskOrderRow & { terminal_code: string })[]>(
        'k.*',
        't.terminal_code as terminal_code',
      );

    return Promise.all(
      rows.map(async (row) => ({
        ...this.view(row),
        ...(await this.figuresOf(row)),
        terminal_id: row.terminal_id,
        terminal_code: row.terminal_code,
        pos_order_id: row.pos_order_id,
        card_txn_ref: row.card_txn_ref,
        card_auth_code: row.card_auth_code,
        paid_at: row.paid_at,
        kitchen_sent_at: row.kitchen_sent_at,
        payment_recorded_at: row.payment_recorded_at,
        cancel_reason: row.cancel_reason,
        pos_error: row.pos_error,
        refund_status: row.refund_status,
        refund_note: row.refund_note,
        refund_attempts: row.refund_attempts,
        late_approval_at: row.late_approval_at,
      })),
    );
  }

  /* X1_REMAINING: retry the automatic refund of a late card approval now */
  async retryRefund(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const row = await this.loadForStaff(id, user, scope);

    if (
      row.refund_status !== 'failed' &&
      row.refund_status !== 'manual_required'
    ) {
      throw new ConflictException({
        code: 'KIOSK_REFUND_NOT_RETRYABLE',
        message: `The refund is ${row.refund_status ?? 'not needed'}; only a failed or manual refund can be retried.`,
      });
    }

    await this.refunds.attempt({ ...row, refund_attempts: 0 });

    const after = await this.reload(row.id);

    return {
      id: after.id,
      refund_status: after.refund_status,
      refund_note: after.refund_note,
    };
  }

  /* X1_REMAINING: the manager refunded the card by hand at the terminal / provider */
  async resolveRefund(
    id: string,
    dto: KioskRefundResolveDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const row = await this.loadForStaff(id, user, scope);

    if (
      row.refund_status !== 'manual_required' &&
      row.refund_status !== 'failed' &&
      row.refund_status !== 'pending'
    ) {
      throw new ConflictException({
        code: 'KIOSK_REFUND_NOT_PENDING',
        message: `There is nothing to resolve: the refund is ${row.refund_status ?? 'not needed'}.`,
      });
    }

    await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ id })
      .update({
        refund_status: 'resolved',
        refund_note: `resolved by hand: ${dto.note}`.slice(0, 300),
        refund_updated_at: new Date(),
        pos_error: null,
        updated_at: new Date(),
      });

    const after = await this.reload(row.id);

    return {
      id: after.id,
      refund_status: after.refund_status,
      refund_note: after.refund_note,
    };
  }

  private async loadForStaff(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<KioskOrderRow> {
    const row = await this.reload(id);

    assertBranchInScope(scope, row.branch_id);
    this.assertPermission(user, 'pos.kiosk.manage', row.branch_id);

    return row;
  }

  /* the card terminal bridge (or the cashier) reports the result of the sale */
  async cardResult(
    id: string,
    dto: KioskCardResultDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const row = await this.loadForStaff(id, user, scope);

    /* X1_REMAINING: an approval for an order that was already cancelled is refunded, not refused */
    if (
      row.status === 'cancelled' &&
      row.payment_method === 'card' &&
      dto.result === 'approved'
    ) {
      await this.refunds.lateApproval(
        row,
        dto.txn_ref ?? null,
        dto.auth_code ?? null,
        'card_result',
      );

      const after = await this.reload(row.id);

      return {
        ...this.view(after),
        refund_status: after.refund_status,
        refund_note: after.refund_note,
      };
    }

    if (row.status !== 'awaiting_payment' || row.payment_method !== 'card') {
      throw new ConflictException({
        code: 'KIOSK_ORDER_NOT_AWAITING_PAYMENT',
        message: `The order is ${row.status}.`,
      });
    }

    if (dto.result === 'approved') {
      await this.approve(row.id, dto.txn_ref ?? null, dto.auth_code ?? null, {
        brand: dto.card_brand,
        last4: dto.card_last4,
      });
    } else {
      await this.decline(row.id, dto.reason ?? 'declined');
    }

    return this.view(await this.reload(row.id));
  }

  async staffCancel(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const row = await this.loadForStaff(id, user, scope);

    if (row.status === 'cancelled') return this.view(row);

    if (!['awaiting_payment', 'payment_declined'].includes(row.status)) {
      throw notCancellable(row.status);
    }

    await this.cancelRow(row, `staff: ${reason}`);

    return this.view(await this.reload(row.id));
  }

  async devices(
    branchId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, branchId);
    this.assertPermission(user, 'pos.kiosk.view', branchId);

    return this.db()('pos_terminals')
      .withSchema(APP)
      .where({ branch_id: branchId, kind: 'kiosk' })
      .orderBy('terminal_code')
      .select<
        {
          id: string;
          terminal_code: string;
          name: string;
          status: string;
          last_seen_at: Date | null;
          card_device_ref: string | null;
        }[]
      >(
        'id',
        'terminal_code',
        'name',
        'status',
        'last_seen_at',
        'card_device_ref',
      );
  }

  async updateDevice(
    terminalId: string,
    dto: UpdateKioskDeviceDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const terminal = await this.db()('pos_terminals')
      .withSchema(APP)
      .where({ id: terminalId, kind: 'kiosk' })
      .select<{ id: string; branch_id: string }[]>('id', 'branch_id')
      .first();

    if (!terminal) {
      throw new NotFoundException({
        code: 'KIOSK_DEVICE_NOT_FOUND',
        message: 'There is no kiosk terminal with this id.',
      });
    }

    assertBranchInScope(scope, terminal.branch_id);
    this.assertPermission(user, 'pos.kiosk.manage', terminal.branch_id);

    if (dto.card_device_ref !== undefined) {
      await this.db()('pos_terminals')
        .withSchema(APP)
        .where({ id: terminalId })
        .update({
          card_device_ref: dto.card_device_ref,
          updated_at: new Date(),
        });
    }

    return this.devices(terminal.branch_id, user, scope);
  }

  /* ---------- job ---------- */

  async sweep(): Promise<void> {
    const waiting = await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ status: 'awaiting_payment' })
      .orderBy('created_at', 'asc')
      .limit(SWEEP_LIMIT)
      .select<KioskOrderRow[]>('*');

    for (const row of waiting) {
      try {
        await this.refresh(row);
      } catch (error) {
        this.logger.warn(`kiosk sweep ${row.id}: ${errorMessage(error)}`);
      }
    }

    const retry = await this.db()('qr_kiosk_orders')
      .withSchema(APP)
      .where({ status: 'confirmed', payment_method: 'card' })
      .where('pos_attempts', '<', MAX_POS_ATTEMPTS)
      .where((b) => {
        void b.whereNull('kitchen_sent_at').orWhereNull('payment_recorded_at');
      })
      .where('updated_at', '<', new Date(Date.now() - 20_000))
      .orderBy('created_at', 'asc')
      .limit(SWEEP_LIMIT)
      .select<KioskOrderRow[]>('*');

    for (const row of retry) {
      try {
        await this.finishPos(row);
      } catch (error) {
        this.logger.warn(`kiosk retry ${row.id}: ${errorMessage(error)}`);
      }
    }

    /* X1_REMAINING: cards approved after a cancel (late check + refund retries) */
    try {
      await this.refunds.sweep();
    } catch (error) {
      this.logger.warn(`kiosk refund sweep: ${errorMessage(error)}`);
    }
  }
}
