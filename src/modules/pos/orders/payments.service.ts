import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import { WalletService } from '../../crm/wallet/wallet.service';
import { EinvoiceService } from '../../einvoicing/einvoice.service';
import { PosGuardsService } from '../../glue/pos-guards.service';
import { LoyaltyService } from '../../loyalty/points/loyalty.service';
import { SalHouseAccountService } from '../../sales/customers/house-account.service';
import { PayPosBridgeService } from '../../payments/bridge/pay-pos-bridge.service';

import type { CreatePaymentDto, PreviewRedemptionDto } from './dto/payment.dto';
import { PosAuthService } from '../auth/pos-auth.service';
import { TerminalsService } from '../terminals/terminals.service';

import { CreditService } from './credit.service';
import { InvoicesService, MATCH_MARGIN } from './invoices.service';
import { OrderEventsService } from './order-events.service';
import { OrderKitchenService } from './order-kitchen.service';
import { PosStaffService } from './pos-staff.service';
import { OrdersService } from './orders.service';
import { PAYABLE_STATUSES } from './orders.types';
import type { OrderRow, PaymentRow, PaymentSettlement } from './orders.types';
import { PosPromotionsService } from './pos-promotions.service';
import { PosQrNotifyService } from './pos-qr-notify.service';

const APP = 'app';

/* methods that are ready now; the rest wait for their own modules */
const READY_METHODS = [
  'cash',
  'card',
  'wallet',
  'bank_transfer',
  'cheque',
  'on_account',
  'credit',
  'loyalty_points',
  'gift_card',
];

/* X1_REMAINING: methods a blacklisted customer may not use (glue crm_blacklist_mode) */
const BLACKLIST_GUARDED_METHODS = [
  'on_account',
  'credit',
  'cheque',
  'wallet',
  'loyalty_points',
];

/* a tip is only taken with money that reaches the drawer or the bank */
const TIP_METHODS = ['cash', 'card', 'wallet', 'bank_transfer'];

/* E4: default cheque approval threshold (JOD) while the branch has none */
const DEFAULT_CHEQUE_THRESHOLD = '500.000';

const NOT_READY: Record<string, string> = {
  voucher:
    'Discount vouchers are handled by the promotions module, not as a payment method.',
};
/* the error code inside a Nest exception body, if any */
function errorCode(error: HttpException): string | null {
  const body = error.getResponse();

  if (typeof body === 'object' && 'code' in body) {
    return typeof body.code === 'string' ? body.code : null;
  }

  return null;
}

interface ShiftLite {
  id: string;
}

interface SessionLite {
  id: string;
}

@Injectable()
export class PaymentsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly orders: OrdersService,
    private readonly invoices: InvoicesService,
    private readonly events: OrderEventsService,
    private readonly credit: CreditService,
    private readonly posAuth: PosAuthService,
    private readonly terminals: TerminalsService,
    private readonly wallet: WalletService,
    private readonly loyalty: LoyaltyService,
    private readonly houseAccount: SalHouseAccountService,
    private readonly promos: PosPromotionsService,
    private readonly qr: PosQrNotifyService,
    private readonly einvoice: EinvoiceService,
    private readonly payBridge: PayPosBridgeService,
    private readonly posGuards: PosGuardsService,
    private readonly orderKitchen: OrderKitchenService,
    private readonly posStaff: PosStaffService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async list(
    orderId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    await this.orders.get(orderId, user, scope);

    const rows = await this.db()('pos_payments')
      .withSchema(APP)
      .where({ order_id: orderId })
      .orderBy('created_at')
      .select<PaymentRow[]>('*');
    const paid = rows
      .filter((p) => p.status === 'completed')
      .reduce((s, p) => s.plus(p.amount), new Decimal(0));

    return { items: rows, paid: paid.toFixed(3) };
  }

  async pay(
    orderId: string,
    dto: CreatePaymentDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null = null,
  ) {
    const userId = user.claims.sub;

    if (!READY_METHODS.includes(dto.method)) {
      throw new UnprocessableEntityException({
        code: 'POS_PAYMENT_METHOD_NOT_READY',
        message:
          NOT_READY[dto.method] ??
          `The ${dto.method} method is not available yet.`,
      });
    }

    if ((dto.tip_amount ?? 0) > 0 && !TIP_METHODS.includes(dto.method)) {
      throw new UnprocessableEntityException({
        code: 'POS_TIP_METHOD_INVALID',
        message: 'A tip cannot be taken with this payment method.',
      });
    }

    if (dto.method === 'cheque') {
      if (!dto.cheque_no || !dto.bank_name || !dto.due_date) {
        throw new UnprocessableEntityException({
          code: 'POS_CHEQUE_DETAILS_REQUIRED',
          message: 'Cheque number, bank and due date are required.',
        });
      }
    } else if (
      dto.method !== 'cash' &&
      dto.method !== 'on_account' &&
      dto.method !== 'credit' &&
      dto.method !== 'loyalty_points' &&
      dto.method !== 'gift_card' &&
      !dto.reference
    ) {
      throw new UnprocessableEntityException({
        code: 'POS_PAYMENT_REFERENCE_REQUIRED',
        message: 'A reference is required for this payment method.',
      });
    }

    if (dto.method === 'loyalty_points' && !dto.points) {
      throw new UnprocessableEntityException({
        code: 'POS_LOYALTY_POINTS_REQUIRED',
        message: 'Give the number of points to spend.',
      });
    }

    if (dto.method === 'gift_card' && !dto.gift_card_code) {
      throw new UnprocessableEntityException({
        code: 'POS_GIFT_CARD_CODE_REQUIRED',
        message: 'Give the gift card number.',
      });
    }

    if ((dto.tip_amount ?? 0) > 0 && !dto.tip_user_id) {
      throw new UnprocessableEntityException({
        code: 'POS_TIP_USER_REQUIRED',
        message: 'A tip must name the employee it belongs to (B4).',
      });
    }

    let paymentId = '';
    let issuedTable: string | null = null;
    let invoiceIssued = false;
    let issuedInvoiceId = '';
    let sentOnPay = false;

    await this.orders.mutateOrder(
      orderId,
      user,
      scope,
      async (trx, order) => {
        if (
          !hasPermissionForBranch(
            user.authorization.assignments,
            'pos.payment.create',
            order.branch_id,
          )
        ) {
          throw new ForbiddenException({
            code: 'PERMISSION_DENIED',
            message: 'You cannot take payments in this branch.',
          });
        }

        /* B1: the tip owner must be active staff of this branch */
        if (
          (dto.tip_amount ?? 0) > 0 &&
          dto.tip_user_id &&
          !(await this.posStaff.isStaffOfBranch(
            dto.tip_user_id,
            order.branch_id,
          ))
        ) {
          throw new UnprocessableEntityException({
            code: 'POS_TIP_USER_INVALID',
            message: 'The tip owner is not an active employee of this branch.',
          });
        }

        if (dto.client_generated_id) {
          const dup = await trx('pos_payments')
            .withSchema(APP)
            .where({
              terminal_id: dto.terminal_id,
              client_generated_id: dto.client_generated_id,
            })
            .select<{ id: string }[]>('id')
            .first();

          if (dup) {
            paymentId = dup.id;

            return;
          }
        }

        /* A5: the money goes to the shift and cash session that collects it */
        const terminal = await trx('pos_terminals')
          .withSchema(APP)
          .where({ id: dto.terminal_id })
          .select<{ id: string; branch_id: string; status: string }[]>(
            'id',
            'branch_id',
            'status',
          )
          .first();

        if (
          !terminal ||
          terminal.status !== 'active' ||
          terminal.branch_id !== order.branch_id
        ) {
          throw new UnprocessableEntityException({
            code: 'POS_TERMINAL_INVALID',
            message: 'The terminal is not valid for this branch.',
          });
        }

        const shift = await trx('ses_shifts')
          .withSchema(APP)
          .where({ terminal_id: terminal.id, status: 'open' })
          .select<ShiftLite[]>('id')
          .first();
        const session = await trx('ses_cash_sessions')
          .withSchema(APP)
          .where({ terminal_id: terminal.id, status: 'open' })
          .select<SessionLite[]>('id')
          .first();

        if (!shift || !session) {
          throw new ConflictException({
            code: 'POS_NO_OPEN_SHIFT',
            message: 'Open a work period and cash session on this terminal.',
          });
        }

        if (!PAYABLE_STATUSES.includes(order.status)) {
          throw new ConflictException({
            code: 'POS_ORDER_NOT_PAYABLE',
            message: `The order is ${order.status} and cannot take payments.`,
          });
        }

        /*
         * P1: a bill never closes with lines the kitchen/stock never saw.
         * The pending lines go through the same path as actions/send (stock +
         * COGS); a failure (409 INSUFFICIENT_STOCK ...) aborts the payment.
         */
        const unsent = await trx('pos_order_lines')
          .withSchema(APP)
          .where({
            order_id: order.id,
            status: 'active',
            kitchen_status: 'pending',
          })
          .count<{ count: string }[]>('id as count')
          .first();

        if (Number(unsent?.count ?? 0) > 0) {
          await this.orderKitchen.sendPendingInTrx(
            trx,
            order,
            {},
            user,
            scope,
            { batch: 0, lines: 0, without_recipe: [] },
            true,
          );
          sentOnPay = true;
        }

        let payable: Decimal;

        if (order.payable_total === null) {
          const quote = await this.invoices.quote(trx, order, userId);

          payable = new Decimal(quote.result.totals.grand_total);

          await trx('pos_orders')
            .withSchema(APP)
            .where({ id: order.id })
            .update({ payable_total: payable.toFixed(4) });
          order.payable_total = payable.toFixed(4);
          /* PRM: the bill is frozen - final posting of the promotions (409 PRM_LIMIT_REACHED if a limit was taken meanwhile) */
          await this.promos.commit(trx, order.id, userId);
        } else {
          payable = new Decimal(order.payable_total);
        }

        const done = await trx('pos_payments')
          .withSchema(APP)
          .where({ order_id: order.id, status: 'completed' })
          .select<PaymentRow[]>('*');
        const paidBefore = done.reduce(
          (s, p) => s.plus(p.amount),
          new Decimal(0),
        );
        const remaining = payable.minus(paidBefore);
        const given = new Decimal(dto.amount);
        let applied = given;
        let change = new Decimal(0);

        if (dto.method === 'cash') {
          applied = Decimal.min(given, remaining);
          change = given.minus(applied);
        } else if (
          dto.method !== 'loyalty_points' &&
          given.gt(remaining.plus(MATCH_MARGIN))
        ) {
          throw new UnprocessableEntityException({
            code: 'POS_OVERPAYMENT',
            message: 'The amount is more than what remains of the bill.',
            remaining: remaining.toFixed(3),
          });
        }

        let customerId = dto.customer_id ?? order.customer_id;

        /* B25: the till may send the SAL corporate customer; it maps to its linked CRM customer */
        if (dto.method === 'on_account' && dto.sales_customer_id) {
          const sal = await trx('sal_customers')
            .withSchema(APP)
            .where({ id: dto.sales_customer_id })
            .select<
              { linked_crm_customer_id: string | null; status: string }[]
            >('linked_crm_customer_id', 'status')
            .first();

          if (!sal || !sal.linked_crm_customer_id) {
            throw new UnprocessableEntityException({
              code: 'POS_CUSTOMER_REQUIRED',
              message:
                'This corporate customer is not linked to a customer record, so it cannot pay on account from the till.',
            });
          }

          customerId = sal.linked_crm_customer_id;
        }

        /*
         * X1_REMAINING: a blacklisted customer cannot use a credit-type
         * method (on account, store credit, cheque, wallet, points) without
         * pos.blacklist.override. Cash / card / bank transfer stay allowed.
         */
        if (customerId && BLACKLIST_GUARDED_METHODS.includes(dto.method)) {
          await this.posGuards.checkCustomer(
            trx,
            customerId,
            hasPermissionForBranch(
              user.authorization.assignments,
              'pos.blacklist.override',
              order.branch_id,
            ),
          );
        }

        if (dto.method === 'on_account') {
          if (!customerId) {
            throw new UnprocessableEntityException({
              code: 'POS_CUSTOMER_REQUIRED',
              message: 'A sale on account needs a customer.',
            });
          }

          /* SAL: a linked corporate customer with a house account is decided by SAL (its limit, holds, override) */
          const handledBySal = await this.checkHouseAccount(
            trx,
            order,
            customerId,
            applied,
            dto,
            terminal.id,
            userId,
            scope,
            ip,
          );

          if (!handledBySal) {
            const limit = await this.credit.limitOf(trx, customerId);

            if (!limit || !limit.is_active) {
              throw new UnprocessableEntityException({
                code: 'POS_NO_CREDIT_LIMIT',
                message: 'This customer has no active credit limit.',
              });
            }

            const balance = await this.credit.balance(trx, customerId);

            if (balance.plus(applied).gt(limit.credit_limit)) {
              if (!dto.approver_pin) {
                throw new ConflictException({
                  code: 'CREDIT_LIMIT_EXCEEDED',
                  message:
                    'The sale is over the credit limit; a manager approval is required.',
                  credit_limit: limit.credit_limit,
                  open_balance: balance.toFixed(3),
                });
              }

              const posTerminal = await this.terminals.get(terminal.id, scope);
              const approver = await this.posAuth.verifyApprover(
                posTerminal,
                dto.approver_pin,
                'pos.credit.override',
                null,
                ip,
              );

              await this.events.append(
                trx,
                order.id,
                'credit_limit_overridden',
                userId,
                {
                  approver_user_id: approver.id,
                  approval_channel: approver.approval_channel,
                  credit_limit: limit.credit_limit,
                  open_balance: balance.toFixed(3),
                  amount: applied.toFixed(3),
                },
              );
            }
          }
        }

        if (dto.method === 'cheque') {
          await this.assertChequeApproval(
            trx,
            order,
            customerId,
            applied,
            dto,
            terminal.id,
            user,
            scope,
            ip,
          );
        }

        const newPaymentId = randomUUID();
        /* N1_PAY: a card reference that is one of our payment intents must be paid, unused and for this order (null = manual card, old behaviour) */
        const cardIntent =
          dto.method === 'card' && dto.reference
            ? await this.payBridge.verifyForPos(trx, {
                reference: dto.reference,
                orderId: order.id,
                amount: applied.toFixed(4),
              })
            : null;
        let settlement: PaymentSettlement | null = null;
        let giftRemaining: string | null = null;

        if (dto.method === 'loyalty_points') {
          /* the points of the customer ON the order are spent (identity check inside LOY) */
          if (!order.customer_id) {
            throw new UnprocessableEntityException({
              code: 'POS_CUSTOMER_REQUIRED',
              message: 'Paying with points needs a customer on the order.',
            });
          }

          const spend = await this.loyalty.redeemPoints(trx, {
            customerId: order.customer_id,
            points: dto.points ?? 0,
            orderId: order.id,
            branchId: order.branch_id,
            userId,
            idempotencyKey: `pos-payment:${newPaymentId}`,
            paymentId: newPaymentId,
            billRemaining: remaining.toFixed(4),
            offersStackable: !(await this.promos.hasNonStackable(
              trx,
              order.id,
            )),
            pin: dto.loyalty_pin ?? null,
            phoneLast4: dto.phone_last4 ?? null,
          });

          applied = new Decimal(spend.value);

          if (applied.gt(remaining.plus(MATCH_MARGIN))) {
            throw new UnprocessableEntityException({
              code: 'POS_OVERPAYMENT',
              message:
                'The points are worth more than what remains of the bill.',
              remaining: remaining.toFixed(3),
            });
          }

          settlement = {
            settlement_key: spend.settlement_key,
            parts: spend.parts,
            points: spend.points,
          };
        } else if (dto.method === 'gift_card') {
          const card = await this.loyalty.redeemGiftCard(trx, {
            cardNumber: dto.gift_card_code ?? '',
            pin: dto.gift_card_pin ?? dto.pin ?? null,
            amount: applied.toFixed(4),
            branchId: order.branch_id,
            orderId: order.id,
            paymentId: newPaymentId,
            userId,
            idempotencyKey: `pos-payment:${newPaymentId}`,
          });

          applied = new Decimal(card.applied_amount);

          if (applied.lte(0)) {
            throw new UnprocessableEntityException({
              code: 'INSUFFICIENT_BALANCE',
              message: 'The gift card has no balance left.',
            });
          }

          giftRemaining = card.remaining_to_pay;
          settlement = {
            settlement_key: card.settlement_key,
            parts: card.parts,
            card_id: card.card_id,
            masked_number: card.masked_number,
          };
        }

        const share = dto.share_id
          ? await this.requireShare(trx, order.id, dto.share_id, applied)
          : null;
        let walletFunding: string | null = null;

        if (dto.method === 'credit') {
          if (!customerId) {
            throw new UnprocessableEntityException({
              code: 'POS_CUSTOMER_REQUIRED',
              message: 'Paying from the wallet needs a customer on the order.',
            });
          }

          const parts = await this.wallet.spend(trx, {
            customer_id: customerId,
            amount: applied,
            branch_id: order.branch_id,
            reference_id: newPaymentId,
            idempotency_key: `pos-payment:${newPaymentId}`,
            user_id: userId,
          });

          walletFunding = JSON.stringify(parts);
        }

        const [payment] = await trx('pos_payments')
          .withSchema(APP)
          .insert({
            id: newPaymentId,
            order_id: order.id,
            branch_id: order.branch_id,
            terminal_id: terminal.id,
            shift_id: shift.id,
            cash_session_id: session.id,
            method: dto.method,
            amount: applied.toFixed(4),
            tendered: dto.method === 'cash' ? given.toFixed(4) : null,
            change_given: change.toFixed(4),
            tip_amount: new Decimal(dto.tip_amount ?? 0).toFixed(4),
            tip_user_id: dto.tip_user_id ?? null,
            currency_code: order.currency_code,
            reference: dto.reference ?? dto.po_number ?? null,
            customer_id: customerId,
            wallet_funding: walletFunding,
            settlement: settlement ? JSON.stringify(settlement) : null,
            client_generated_id: dto.client_generated_id ?? null,
            created_by: userId,
          })
          .returning<PaymentRow[]>('*');

        paymentId = payment.id;

        if (cardIntent) {
          await this.payBridge.linkPosPayment(
            trx,
            cardIntent.intent_id,
            payment.id,
          );
        }

        if (share) {
          await trx('pos_split_shares')
            .withSchema(APP)
            .where({ id: share.id })
            .update({
              status: 'paid',
              payment_id: payment.id,
              paid_at: new Date(),
            });
        }

        if (dto.method === 'cheque') {
          const [cheque] = await trx('pos_cheques')
            .withSchema(APP)
            .insert({
              payment_id: payment.id,
              order_id: order.id,
              branch_id: order.branch_id,
              cheque_no: dto.cheque_no,
              bank_name: dto.bank_name,
              drawer_name: dto.drawer_name ?? null,
              due_date: dto.due_date,
              amount: applied.toFixed(4),
              currency_code: order.currency_code,
              customer_id: customerId,
              received_by: userId,
            })
            .returning<{ id: string }[]>('id');

          await trx('pos_cheque_events').withSchema(APP).insert({
            cheque_id: cheque.id,
            from_status: null,
            to_status: 'received',
            actor_user_id: userId,
          });
        }
        await this.events.append(trx, order.id, 'payment_added', userId, {
          payment_id: payment.id,
          method: dto.method,
          amount: applied.toFixed(3),
          tip_amount: payment.tip_amount,
          ...(settlement
            ? {
                points: settlement.points ?? null,
                card: settlement.masked_number ?? null,
                remaining_to_pay: giftRemaining,
              }
            : {}),
        });

        const left = remaining.minus(applied);

        if (left.abs().lte(MATCH_MARGIN)) {
          const issued = await this.invoices.issue(
            trx,
            order,
            [...done, payment],
            user,
          );

          issuedInvoiceId = issued.id;
          invoiceIssued = true;
          issuedTable = order.table_id;
        }
      },
      { statuses: PAYABLE_STATUSES, allowPayments: true },
    );

    /* QR: the lines sent by the payment confirm the order (after commit, never throws) */
    if (sentOnPay) await this.qr.confirmed(orderId);

    /* QR: the table is freed once the invoice is issued (after commit, never throws) */
    if (invoiceIssued) await this.qr.freed(issuedTable, 'paid');

    /* EIN: queue the e-invoice after the sale committed (never throws, fail-open) */
    if (issuedInvoiceId.length > 0) {
      await this.einvoice.enqueueForSource('pos_invoice', issuedInvoiceId);
    }

    const view = await this.orders.get(orderId, user, scope);
    const payments = await this.list(orderId, user, scope);

    return { payment_id: paymentId, order: view, ...payments };
  }

  /*
   * SAL house account (CRM decision C7). Returns true when SAL owns the
   * credit decision (POS then skips its own limit). A manager PIN holding
   * sal.credit_hold.override can override a CREDIT_LIMIT_EXCEEDED.
   */
  private async checkHouseAccount(
    trx: Knex.Transaction,
    order: OrderRow,
    customerId: string,
    applied: Decimal,
    dto: CreatePaymentDto,
    terminalId: string,
    userId: string,
    scope: DataScope,
    ip: string | null,
  ): Promise<boolean> {
    try {
      const house = await this.houseAccount.checkOnAccountSale(trx, {
        crm_customer_id: customerId,
        amount: applied,
        branch_id: order.branch_id,
      });

      return house.handled;
    } catch (error) {
      if (
        !(error instanceof HttpException) ||
        !dto.approver_pin ||
        errorCode(error) !== 'CREDIT_LIMIT_EXCEEDED'
      ) {
        throw error;
      }
    }

    const posTerminal = await this.terminals.get(terminalId, scope);
    const approver = await this.posAuth.verifyApprover(
      posTerminal,
      dto.approver_pin,
      'sal.credit_hold.override',
      null,
      ip,
    );
    const house = await this.houseAccount.checkOnAccountSale(trx, {
      crm_customer_id: customerId,
      amount: applied,
      branch_id: order.branch_id,
      override: {
        userId: approver.id,
        reason: 'POS sale on account approved at the till',
      },
    });

    await this.events.append(trx, order.id, 'credit_limit_overridden', userId, {
      approver_user_id: approver.id,
      approval_channel: approver.approval_channel,
      amount: applied.toFixed(3),
      source: 'sal',
    });

    return house.handled;
  }

  /* LOY: what the customer's points are worth on this bill (for the till) */
  async previewPoints(
    orderId: string,
    dto: PreviewRedemptionDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    await this.orders.get(orderId, user, scope);

    const order = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<OrderRow[]>('*')
      .first();

    if (!order?.customer_id) {
      throw new UnprocessableEntityException({
        code: 'POS_CUSTOMER_REQUIRED',
        message: 'Paying with points needs a customer on the order.',
      });
    }

    const paid = await this.db()('pos_payments')
      .withSchema(APP)
      .where({ order_id: orderId, status: 'completed' })
      .sum<{ sum: string | null }>('amount as sum')
      .first();
    const total = order.payable_total
      ? new Decimal(order.payable_total)
      : new Decimal(
          (await this.invoices.quote(this.db(), order, user.claims.sub)).result
            .totals.grand_total,
        );

    return this.loyalty.previewRedemption({
      customerId: order.customer_id,
      branchId: order.branch_id,
      orderId,
      billRemaining: total.minus(paid?.sum ?? 0).toFixed(4),
      requestedPoints: dto.points ?? null,
      offersStackable: !(await this.promos.hasNonStackable(this.db(), orderId)),
    });
  }

  /* D1: an open equal-split share of this order whose amount matches */
  private async requireShare(
    trx: Knex.Transaction,
    orderId: string,
    shareId: string,
    applied: Decimal,
  ): Promise<{ id: string }> {
    const share = await trx('pos_split_shares')
      .withSchema(APP)
      .where({ id: shareId, order_id: orderId })
      .forUpdate()
      .select<{ id: string; amount: string; status: string }[]>(
        'id',
        'amount',
        'status',
      )
      .first();

    if (!share) {
      throw new NotFoundException({
        code: 'POS_SHARE_NOT_FOUND',
        message: 'The split share was not found on this order.',
      });
    }

    if (share.status !== 'open') {
      throw new ConflictException({
        code: 'POS_SHARE_NOT_OPEN',
        message: 'This split share is already paid or cancelled.',
      });
    }

    if (applied.minus(share.amount).abs().gt(MATCH_MARGIN)) {
      throw new UnprocessableEntityException({
        code: 'POS_SHARE_AMOUNT_MISMATCH',
        message: 'The payment must equal the amount of the share.',
        share_amount: new Decimal(share.amount).toFixed(3),
      });
    }

    return { id: share.id };
  }

  /*
   * E4: a cheque from a new customer (no paid order in the customer visits)
   * or above the branch threshold needs a manager approval
   * (pos.cheque.approve), by PIN / remote code or by the cashier's own right.
   */
  private async assertChequeApproval(
    trx: Knex.Transaction,
    order: OrderRow,
    customerId: string | null,
    applied: Decimal,
    dto: CreatePaymentDto,
    terminalId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null,
  ): Promise<void> {
    const settings = await trx('pos_branch_settings')
      .withSchema(APP)
      .where({ branch_id: order.branch_id })
      .select<{ cheque_approval_threshold: string | null }[]>(
        'cheque_approval_threshold',
      )
      .first();
    const threshold = new Decimal(
      settings?.cheque_approval_threshold ?? DEFAULT_CHEQUE_THRESHOLD,
    );
    let isNew = true;

    if (customerId) {
      const previous = await trx('crm_customer_visits as v')
        .withSchema(APP)
        .join('pos_orders as o', 'o.id', 'v.order_id')
        .where('v.customer_id', customerId)
        .where('v.is_voided', false)
        .whereIn('o.status', ['paid', 'closed'])
        .whereNot('o.id', order.id)
        .select<{ id: string }[]>('v.id')
        .first();

      isNew = !previous;
    }

    const overAmount = applied.gt(threshold);

    if (!isNew && !overAmount) return;

    const reason = isNew ? 'new_customer' : 'amount_over_threshold';
    let approvedBy = user.claims.sub;
    let channel: 'pin' | 'remote' | null = null;

    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        'pos.cheque.approve',
        order.branch_id,
      )
    ) {
      if (!dto.approver_pin) {
        throw new UnprocessableEntityException({
          code: 'POS_CHEQUE_APPROVAL_REQUIRED',
          message:
            'This cheque needs a manager approval (new customer or amount over the limit).',
          reason,
          threshold: threshold.toFixed(3),
        });
      }

      const posTerminal = await this.terminals.get(terminalId, scope);
      const approver = await this.posAuth.verifyApprover(
        posTerminal,
        dto.approver_pin,
        'pos.cheque.approve',
        null,
        ip,
      );

      approvedBy = approver.id;
      channel = approver.approval_channel;
    }

    await this.events.append(
      trx,
      order.id,
      'cheque_risk_approved',
      user.claims.sub,
      {
        reason,
        amount: applied.toFixed(3),
        threshold: threshold.toFixed(3),
        approver_user_id: approvedBy,
        approval_channel: channel,
      },
    );
  }

  /* A7: a paid order is closed by the cashier; no cancel afterwards (B7) */
  async close(
    orderId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const userId = user.claims.sub;

    return this.orders.mutateOrder(
      orderId,
      user,
      scope,
      async (trx: Knex.Transaction, order: OrderRow) => {
        /* P1: a closed order never has pending lines */
        const unsent = await trx('pos_order_lines')
          .withSchema(APP)
          .where({
            order_id: order.id,
            status: 'active',
            kitchen_status: 'pending',
          })
          .count<{ count: string }[]>('id as count')
          .first();

        if (Number(unsent?.count ?? 0) > 0) {
          throw new UnprocessableEntityException({
            code: 'POS_UNSENT_LINES',
            message: 'The order still has lines that were never sent.',
          });
        }

        await trx('pos_orders')
          .withSchema(APP)
          .where({ id: order.id })
          .update({ status: 'closed', closed_at: new Date() });
        await this.events.append(trx, order.id, 'closed', userId, {});
      },
      { statuses: ['paid'], allowPayments: true },
    );
  }
}
