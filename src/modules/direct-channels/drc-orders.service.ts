import { randomUUID } from 'node:crypto';
import { randomInt } from 'node:crypto';

import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { DataScope } from '../../auth/authorization/data-scope';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';
import { CustomersService } from '../crm/customers/customers.service';
import { ActivationGuardService } from '../glue/activation-guard.service';
import { GlueSettingsService } from '../glue/glue-settings.service';

import { DrcAuthService } from './drc-auth.service';
import { DrcCartService } from './drc-cart.service';
import { DrcPosBridgeService } from './drc-pos-bridge.service';
import { DrcSettingsService } from './drc-settings.service';
import type { CheckoutDto } from './dto/drc-public.dto';
import type { OrdersQueryDto } from './dto/drc-admin.dto';
import {
  APP,
  DRC_PAYMENT_GATEWAY,
  errorMessage,
  isUnique,
  money,
  newToken,
} from './drc.constants';
import type { CartRow, DrcSessionContext, Quote } from './drc.types';
import type { PaymentGateway } from './providers/drc-providers';

interface OrderRow {
  id: string;
  order_no: string;
  branch_id: string;
  session_id: string | null;
  customer_id: string | null;
  guest_name: string | null;
  guest_phone: string | null;
  channel: string;
  order_type: string;
  status: string;
  scheduled_for: Date | null;
  delivery_address: Record<string, unknown> | null;
  eta_minutes: number | null;
  currency_code: string;
  subtotal: string;
  discount_total: string;
  delivery_fee: string;
  total: string;
  quote: Quote;
  coupon_code: string | null;
  payment_method: string;
  payment_status: string;
  notes: string | null;
  tracker_token: string;
  pos_order_id: string | null;
  pos_error: string | null;
  pos_attempts: number;
  accepted_at: Date | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  created_at: Date;
  pos_status: string | null;
  branch_code: string;
  branch_name: string;
}

interface LineRow {
  combo_line_id: string | null;
  combo_snapshot: unknown;
  line_no: number;
  item_id: string;
  name: string;
  names: Record<string, string> | null;
  quantity: string;
  unit_price: string;
  modifiers_total: string;
  modifiers: unknown;
  builder: unknown;
  builder_extra: string;
  line_total: string;
  notes: string | null;
}

const ORDER_COLUMNS = [
  'o.id',
  'o.order_no',
  'o.branch_id',
  'o.session_id',
  'o.customer_id',
  'o.guest_name',
  'o.guest_phone',
  'o.channel',
  'o.order_type',
  'o.status',
  'o.scheduled_for',
  'o.delivery_address',
  'o.eta_minutes',
  'o.currency_code',
  'o.subtotal',
  'o.discount_total',
  'o.delivery_fee',
  'o.total',
  'o.quote',
  'o.coupon_code',
  'o.payment_method',
  'o.payment_status',
  'o.notes',
  'o.tracker_token',
  'o.pos_order_id',
  'o.pos_error',
  'o.pos_attempts',
  'o.accepted_at',
  'o.cancelled_at',
  'o.cancel_reason',
  'o.created_at',
  'p.status as pos_status',
  'b.code as branch_code',
  'b.name as branch_name',
];

/* what the customer sees: one simple status from our order + the POS order */
export function customerStatus(
  status: string,
  posStatus: string | null,
): string {
  if (status === 'pending_payment') return 'awaiting_payment';
  if (status !== 'placed') return status;
  if (!posStatus) return 'received';

  switch (posStatus) {
    case 'in_kitchen':
      return 'preparing';
    case 'ready':
      return 'ready';
    case 'served':
    case 'paid':
    case 'closed':
    case 'merged':
      return 'completed';
    case 'voided':
    case 'cancelled':
    case 'refunded':
      return 'cancelled';
    default:
      return 'accepted';
  }
}

/*
 * FR-DRC-001 / 004 / 005 / 008 / 011 - checkout, orders, history, tracking.
 */
@Injectable()
export class DrcOrdersService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly cart: DrcCartService,
    private readonly settings: DrcSettingsService,
    private readonly auth: DrcAuthService,
    private readonly bridge: DrcPosBridgeService,
    private readonly customers: CustomersService,
    @Inject(DRC_PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    private readonly activationGuard: ActivationGuardService,
    private readonly glueSettings: GlueSettingsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private baseQuery(): Knex.QueryBuilder {
    return this.db()('drc_orders as o')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'o.branch_id')
      .leftJoin('pos_orders as p', 'p.id', 'o.pos_order_id');
  }

  /* ---------------- checkout ---------------- */

  async checkout(session: DrcSessionContext, dto: CheckoutDto, ip: string) {
    this.auth.throttle(`checkout:${session.id}`, 5);
    this.auth.throttle(`checkout-ip:${ip}`, 30);

    const existing = await this.db()('drc_orders')
      .withSchema(APP)
      .where({ session_id: session.id, idempotency_key: dto.idempotency_key })
      .select<{ id: string; status: string }[]>('id', 'status')
      .first();

    if (existing && existing.status === 'payment_failed') {
      /* D17: the same key after a refused payment is refused again, no new order */
      const failed = await this.db()('drc_payments')
        .withSchema(APP)
        .where({ order_id: existing.id, kind: 'charge' })
        .orderBy('created_at', 'desc')
        .select<{ error_code: string | null }[]>('error_code')
        .first();

      throw new UnprocessableEntityException({
        code: 'DRC_PAYMENT_DECLINED',
        message:
          'The payment was declined. Try another card or pay on delivery.',
        reason: failed?.error_code ?? 'card_declined',
      });
    }

    if (existing) return this.detailFor(existing.id, session);

    const cart = await this.cart.openCart(session, false);

    if (!cart || !cart.branch_id) {
      throw new ConflictException({
        code: 'DRC_CART_EMPTY',
        message: 'The cart is empty.',
      });
    }

    await this.cart.conflictIfEmpty(cart);

    const settings = await this.settings.get(cart.branch_id);

    if (!settings.online_enabled) {
      throw new NotFoundException({
        code: 'DRC_ONLINE_DISABLED',
        message: 'This branch does not take online orders.',
      });
    }

    /* Z1_GLUE: refused for a branch whose DRC module is not active (when enforce_activation is on) */
    await this.activationGuard.assert(cart.branch_id, 'DRC');

    if (session.kind === 'guest' && !settings.guest_checkout_enabled) {
      throw new ForbiddenException({
        code: 'DRC_LOGIN_REQUIRED',
        message: 'This branch needs you to sign in with your phone number.',
      });
    }

    const contact = await this.contactOf(session, dto);
    const quote = await this.cart.quote(cart, session);

    if (quote.issues.length > 0) {
      throw new UnprocessableEntityException({
        code: 'DRC_CART_INVALID',
        message: quote.issues[0].message,
        issues: quote.issues,
      });
    }

    if (quote.needs_address) {
      throw new UnprocessableEntityException({
        code: 'DRC_ADDRESS_REQUIRED',
        message: 'A delivery order needs an address with coordinates.',
      });
    }

    if (
      dto.expected_total !== undefined &&
      !new Decimal(dto.expected_total).eq(quote.total)
    ) {
      throw new ConflictException({
        code: 'DRC_PRICE_CHANGED',
        message: 'The total changed since you saw it. Review the new total.',
        expected_total: money(dto.expected_total),
        quote,
      });
    }

    if (
      settings.require_allergen_ack &&
      quote.allergens.length > 0 &&
      dto.allergen_ack !== true
    ) {
      throw new UnprocessableEntityException({
        code: 'DRC_ALLERGEN_ACK_REQUIRED',
        message: 'Please confirm you have read the allergen information.',
        allergens: quote.allergens,
      });
    }

    this.assertPayment(dto, quote);

    const address = await this.cart.addressOf(cart, session);
    const online = dto.payment_method === 'online';
    const orderId = await this.insertOrder(
      cart,
      session,
      dto,
      quote,
      contact,
      address,
      online,
    );

    if (online && dto.provider_sdk !== true) {
      const gateway = await this.gateway.charge({
        amount: quote.total,
        currency: quote.currency_code ?? '',
        token: dto.payment_token ?? '',
        reference: orderId,
      });

      await this.db()('drc_payments').withSchema(APP).insert({
        order_id: orderId,
        method: 'online',
        kind: 'charge',
        amount: quote.total,
        currency_code: quote.currency_code,
        status: gateway.status,
        gateway: gateway.gateway,
        gateway_ref: gateway.gateway_ref,
        error_code: gateway.error_code,
      });

      if (gateway.status !== 'succeeded') {
        await this.db()('drc_orders')
          .withSchema(APP)
          .where({ id: orderId })
          .update({
            status: 'payment_failed',
            payment_status: 'failed',
            updated_at: new Date(),
          });
        /* the cart comes back so the customer can try another card */
        await this.db()('drc_carts')
          .withSchema(APP)
          .where({ id: cart.id })
          .update({ status: 'open' })
          .catch(() => undefined);

        throw new UnprocessableEntityException({
          code: 'DRC_PAYMENT_DECLINED',
          message:
            'The payment was declined. Try another card or pay on delivery.',
          reason: gateway.error_code,
        });
      }

      await this.db()('drc_orders')
        .withSchema(APP)
        .where({ id: orderId })
        .update({
          status: 'placed',
          payment_status: 'paid',
          updated_at: new Date(),
        });
    }

    /* hand it to the POS now unless it is scheduled for later (the job does it then) */
    const lead = settings.min_prep_minutes * 60_000;

    /* N1_PAY: a provider_sdk order is pushed when the webhook / refresh marks it paid */
    const awaitingSdk = online && dto.provider_sdk === true;

    if (
      !awaitingSdk &&
      (!cart.scheduled_for || cart.scheduled_for.getTime() <= Date.now() + lead)
    ) {
      await this.bridge.push(orderId);
    }

    return this.detailFor(orderId, session);
  }

  private assertPayment(dto: CheckoutDto, quote: Quote): void {
    if (dto.payment_method === 'cod') {
      const cod = quote.payment_options.cod;

      if (cod.available) return;

      throw new UnprocessableEntityException(
        cod.reason === 'COD_CAP_EXCEEDED'
          ? {
              code: 'DRC_COD_CAP_EXCEEDED',
              message:
                'Cash on delivery is not available above the branch limit. Pay online.',
              max_amount: cod.max_amount,
              total: quote.total,
            }
          : {
              code: 'DRC_COD_DISABLED',
              message: 'Cash on delivery is not available for this branch.',
            },
      );
    }

    if (!quote.payment_options.online.available) {
      throw new UnprocessableEntityException({
        code: 'DRC_ONLINE_PAYMENT_DISABLED',
        message: 'Online payment is not available for this branch.',
      });
    }

    if (!dto.payment_token && dto.provider_sdk !== true) {
      throw new UnprocessableEntityException({
        code: 'DRC_PAYMENT_TOKEN_REQUIRED',
        message: 'Send payment_token from the payment gateway.',
      });
    }
  }

  private async contactOf(
    session: DrcSessionContext,
    dto: CheckoutDto,
  ): Promise<{ name: string | null; phone: string | null }> {
    if (session.customer_id) {
      const customer = await this.db()('crm_customers')
        .withSchema(APP)
        .where({ id: session.customer_id })
        .select<{ is_blacklisted: boolean }[]>('is_blacklisted')
        .first();

      if (customer?.is_blacklisted) {
        throw new ForbiddenException({
          code: 'DRC_CUSTOMER_BLOCKED',
          message:
            'This account cannot place online orders. Please contact the restaurant.',
        });
      }

      return { name: null, phone: null };
    }

    if (!dto.guest) {
      throw new UnprocessableEntityException({
        code: 'DRC_GUEST_CONTACT_REQUIRED',
        message: 'A guest checkout needs the name and phone of the guest.',
      });
    }

    return {
      name: dto.guest.name.trim(),
      phone: await this.customers.parsePhone(dto.guest.phone),
    };
  }

  private async insertOrder(
    cart: CartRow,
    session: DrcSessionContext,
    dto: CheckoutDto,
    quote: Quote,
    contact: { name: string | null; phone: string | null },
    address: unknown,
    online: boolean,
  ): Promise<string> {
    const stamp = new Date().toISOString().slice(2, 10).replace(/-/g, '');

    for (let attempt = 0; attempt < 6; attempt += 1) {
      const orderNo = `${session.channel === 'app' ? 'A' : 'W'}${stamp}${randomInt(1000, 10000)}`;

      try {
        return await this.db().transaction(async (trx) => {
          const converted = await this.cart.markConverted(trx, cart.id);

          if (!converted) {
            throw new ConflictException({
              code: 'DRC_CART_EMPTY',
              message: 'The cart was already checked out.',
            });
          }

          const [row] = await trx('drc_orders')
            .withSchema(APP)
            .insert({
              order_no: orderNo,
              branch_id: cart.branch_id,
              session_id: session.id,
              customer_id: session.customer_id,
              guest_name: contact.name,
              guest_phone: contact.phone,
              channel: session.channel,
              order_type: cart.order_type,
              status: online ? 'pending_payment' : 'placed',
              scheduled_for: cart.scheduled_for,
              delivery_address: address ? JSON.stringify(address) : null,
              delivery_zone_id: quote.delivery?.zone_id ?? null,
              eta_minutes: quote.delivery?.eta_minutes ?? null,
              currency_code: quote.currency_code,
              subtotal: quote.subtotal,
              discount_total: quote.discount_total,
              delivery_fee: new Decimal(quote.delivery_fee)
                .minus(quote.delivery_fee_discount)
                .toFixed(4),
              total: quote.total,
              quote: JSON.stringify(quote),
              coupon_code: cart.coupon_code,
              payment_method: dto.payment_method,
              payment_status: online ? 'pending' : 'cod_due',
              notes: dto.notes ?? cart.notes,
              allergen_ack: dto.allergen_ack === true,
              idempotency_key: dto.idempotency_key,
              tracker_token: newToken(24),
            })
            .returning<{ id: string }[]>('id');

          let lineNo = 0;

          for (const line of quote.lines) {
            /* E8: a meal (combo v2) = one order line per component, tied by combo_line_id.
             * The FIRST row carries the whole price, the snapshot and the selection (the POS
             * bridge re-creates the meal from it); when its component has several units per meal
             * the rest of them go on a free second row. */
            if (line.meal && line.meal_components) {
              const comboLineId = randomUUID();
              const comboId = String(line.meal.combo_id);
              const mealQty = Number(line.quantity);
              const parts: {
                index: number;
                quantity: number;
                carrier: boolean;
              }[] = [];

              line.meal_components.forEach((component, index) => {
                if (index === 0) {
                  parts.push({ index, quantity: mealQty, carrier: true });

                  if (component.quantity > 1) {
                    parts.push({
                      index,
                      quantity: (component.quantity - 1) * mealQty,
                      carrier: false,
                    });
                  }
                } else {
                  parts.push({
                    index,
                    quantity: component.quantity * mealQty,
                    carrier: false,
                  });
                }
              });

              for (const part of parts) {
                const component = line.meal_components[part.index];

                lineNo += 1;
                await trx('drc_order_lines')
                  .withSchema(APP)
                  .insert({
                    order_id: row.id,
                    line_no: lineNo,
                    item_id: component.item_id,
                    combo_id: comboId,
                    combo_line_id: comboLineId,
                    combo_selection: part.carrier
                      ? JSON.stringify(line.meal_selection)
                      : null,
                    combo_snapshot: part.carrier
                      ? JSON.stringify(line.meal)
                      : null,
                    name: component.name.slice(0, 150),
                    names: JSON.stringify(component.names ?? null),
                    quantity: part.quantity,
                    unit_price: part.carrier ? line.unit_price : '0.0000',
                    modifiers_total: '0.0000',
                    modifiers: JSON.stringify(component.modifiers),
                    line_total: part.carrier ? line.line_total : '0.0000',
                    notes: line.notes,
                  });
              }

              continue;
            }

            /* N8_MISC: a combo becomes one order line per component (the first carries the price) */
            if (line.combo) {
              let first = true;

              for (const component of line.combo.components) {
                lineNo += 1;
                await trx('drc_order_lines')
                  .withSchema(APP)
                  .insert({
                    order_id: row.id,
                    line_no: lineNo,
                    item_id: component.item_id,
                    combo_id: line.combo.combo_id,
                    name: `${line.name} - ${component.name}`.slice(0, 150),
                    names: JSON.stringify(line.names),
                    quantity: line.quantity,
                    unit_price: first ? line.unit_price : '0.0000',
                    modifiers_total: '0.0000',
                    modifiers: '[]',
                    line_total: first ? line.line_total : '0.0000',
                    notes: line.notes,
                  });
                first = false;
              }

              continue;
            }

            lineNo += 1;
            await trx('drc_order_lines')
              .withSchema(APP)
              .insert({
                order_id: row.id,
                line_no: lineNo,
                item_id: line.item_id,
                name: line.name,
                names: JSON.stringify(line.names),
                quantity: line.quantity,
                unit_price: line.unit_price,
                modifiers_total: line.modifiers_total,
                modifiers: JSON.stringify(
                  line.modifiers.map((m) => ({
                    group_id: m.group_id,
                    option_id: m.option_id,
                    name: m.name,
                    price_delta: m.price_delta,
                  })),
                ),
                builder: line.builder ? JSON.stringify(line.builder) : null,
                builder_extra: line.builder_extra,
                line_total: line.line_total,
                notes: line.notes,
              });
          }

          return row.id;
        });
      } catch (error) {
        if (!isUnique(error)) throw error;

        const again = await this.db()('drc_orders')
          .withSchema(APP)
          .where({
            session_id: session.id,
            idempotency_key: dto.idempotency_key,
          })
          .select<{ id: string }[]>('id')
          .first();

        /* two identical requests at once: the loser returns the winner's order */
        if (again) return again.id;
      }
    }

    throw new ConflictException({
      code: 'DRC_ORDER_NO_BUSY',
      message: 'Could not allocate an order number. Please retry.',
    });
  }

  /* ---------------- reads ---------------- */

  private shape(row: OrderRow, lines: LineRow[] | null) {
    return {
      id: row.id,
      order_no: row.order_no,
      status: customerStatus(row.status, row.pos_status),
      order_status: row.status,
      branch: { code: row.branch_code, name: row.branch_name },
      channel: row.channel,
      order_type: row.order_type,
      scheduled_for: row.scheduled_for,
      eta_minutes: row.eta_minutes,
      currency_code: row.currency_code,
      subtotal: money(row.subtotal),
      discount_total: money(row.discount_total),
      delivery_fee: money(row.delivery_fee),
      service_charge: money(row.quote?.service_charge ?? 0),
      sales_tax: money(row.quote?.sales_tax ?? 0),
      special_tax: money(row.quote?.special_tax ?? 0),
      price_includes_tax: row.quote?.price_includes_tax ?? false,
      tax_breakdown: row.quote?.tax_breakdown ?? [],
      total: money(row.total),
      coupon_code: row.coupon_code,
      payment_method: row.payment_method,
      payment_status: row.payment_status,
      delivery_address: row.delivery_address,
      notes: row.notes,
      tracker_token: row.tracker_token,
      created_at: row.created_at,
      accepted_at: row.accepted_at,
      cancelled_at: row.cancelled_at,
      cancel_reason: row.cancel_reason,
      lines: lines
        ? lines.map((l) => ({
            line_no: l.line_no,
            item_id: l.item_id,
            name: l.name,
            names: l.names,
            quantity: l.quantity,
            unit_price: money(l.unit_price),
            modifiers_total: money(l.modifiers_total),
            modifiers: l.modifiers,
            combo_line_id: l.combo_line_id,
            meal: l.combo_snapshot ?? null,
            builder: l.builder ?? null,
            builder_extra: money(l.builder_extra),
            line_total: money(l.line_total),
            notes: l.notes,
          }))
        : undefined,
    };
  }

  private async linesOf(orderId: string): Promise<LineRow[]> {
    return this.db()('drc_order_lines')
      .withSchema(APP)
      .where({ order_id: orderId })
      .orderBy('line_no', 'asc')
      .select<LineRow[]>('*');
  }

  private async load(id: string): Promise<OrderRow> {
    const row = await this.baseQuery()
      .where('o.id', id)
      .select<OrderRow[]>(ORDER_COLUMNS)
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'DRC_ORDER_NOT_FOUND',
        message: 'The order was not found.',
      });
    }

    return row;
  }

  /* the order of this session: the customer's own order, or the guest session's */
  private async loadOwned(
    id: string,
    session: DrcSessionContext,
  ): Promise<OrderRow> {
    const row = await this.load(id);
    const mine = session.customer_id
      ? row.customer_id === session.customer_id
      : row.session_id === session.id;

    if (!mine) {
      throw new NotFoundException({
        code: 'DRC_ORDER_NOT_FOUND',
        message: 'The order was not found.',
      });
    }

    return row;
  }

  async detailFor(id: string, session: DrcSessionContext) {
    const row = await this.loadOwned(id, session);
    const detail = this.shape(row, await this.linesOf(row.id));

    return {
      ...detail,
      invoice: await this.invoiceOf(row.pos_order_id),
      payment_expires_at: await this.paymentExpiry(row),
      paid_at: await this.paidAtOf(row.id),
    };
  }

  /* D17: when the online payment succeeded (null for cash / unpaid orders) */
  private async paidAtOf(orderId: string): Promise<Date | null> {
    const row = await this.db()('drc_payments')
      .withSchema(APP)
      .where({ order_id: orderId, kind: 'charge', status: 'succeeded' })
      .min<{ paid_at: Date | null }[]>({ paid_at: 'created_at' })
      .first();

    return row?.paid_at ?? null;
  }

  /*
   * Z1_GLUE: when an unpaid online order is cancelled by the timeout job
   * (null when it is not waiting for a payment or the auto-cancel is off).
   */
  private async paymentExpiry(row: OrderRow): Promise<Date | null> {
    if (row.status !== 'pending_payment' && row.status !== 'payment_failed')
      return null;

    const settings = await this.glueSettings.get();

    if (!settings.drc_unpaid_auto_cancel) return null;

    return new Date(
      new Date(row.created_at).getTime() +
        settings.drc_unpaid_timeout_minutes * 60_000,
    );
  }

  private async invoiceOf(posOrderId: string | null) {
    if (!posOrderId) return null;

    const row = await this.db()('pos_invoices')
      .withSchema(APP)
      .where({ order_id: posOrderId })
      .select<
        {
          invoice_no: string;
          issued_at: Date;
          subtotal: string;
          discount_total: string;
          sales_tax: string;
          grand_total: string;
          status: string;
        }[]
      >(
        'invoice_no',
        'issued_at',
        'subtotal',
        'discount_total',
        'sales_tax',
        'grand_total',
        'status',
      )
      .first();

    return row
      ? {
          invoice_no: row.invoice_no,
          issued_at: row.issued_at,
          subtotal: money(row.subtotal),
          discount_total: money(row.discount_total),
          sales_tax: money(row.sales_tax),
          grand_total: money(row.grand_total),
          status: row.status,
        }
      : null;
  }

  /* the customer's history (FR-DRC-011) */
  async history(session: DrcSessionContext, page = 1, limit = 20) {
    const base = () =>
      this.baseQuery().where('o.customer_id', session.customer_id as string);
    const total = await base()
      .count<{ count: string }[]>('o.id as count')
      .first();
    const rows = await base()
      .orderBy('o.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit)
      .select<OrderRow[]>(ORDER_COLUMNS);

    return {
      page,
      limit,
      total: Number(total?.count ?? 0),
      items: rows.map((r) => this.shape(r, null)),
    };
  }

  /* the public status page by tracker token: no personal or payment data */
  async track(token: string) {
    const row = await this.baseQuery()
      .where('o.tracker_token', token)
      .select<OrderRow[]>(ORDER_COLUMNS)
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'DRC_ORDER_NOT_FOUND',
        message: 'The order was not found.',
      });
    }

    return {
      order_no: row.order_no,
      status: customerStatus(row.status, row.pos_status),
      order_type: row.order_type,
      scheduled_for: row.scheduled_for,
      eta_minutes: row.eta_minutes,
      branch: { code: row.branch_code, name: row.branch_name },
      created_at: row.created_at,
      poll_after_seconds: 15,
    };
  }

  /* ---------------- cancel ---------------- */

  async cancelByCustomer(
    id: string,
    session: DrcSessionContext,
    reason?: string,
  ) {
    const row = await this.loadOwned(id, session);

    await this.cancelRow(row, reason ?? 'cancelled by the customer', true);

    return this.detailFor(id, session);
  }

  async cancelByStaff(
    id: string,
    scope: DataScope,
    reason: string | undefined,
    reject: boolean,
  ) {
    const row = await this.load(id);

    assertBranchInScope(scope, row.branch_id);
    await this.cancelRow(
      row,
      reason ?? (reject ? 'rejected by the restaurant' : 'cancelled by staff'),
      false,
      reject,
    );

    return this.shape(await this.load(id), null);
  }

  private async cancelRow(
    row: OrderRow,
    reason: string,
    byCustomer: boolean,
    reject = false,
  ): Promise<void> {
    const open = row.status === 'placed' || row.status === 'pending_payment';
    const untouched =
      row.pos_status === null ||
      ['draft', 'confirmed', 'parked'].includes(row.pos_status);

    /* a customer can cancel only until the kitchen has it; staff can cancel more but use the POS for that */
    if (!open || !untouched) {
      throw new ConflictException({
        code: 'DRC_CANNOT_CANCEL',
        message: byCustomer
          ? 'The kitchen already started this order. Call the restaurant.'
          : 'The order is already in preparation or closed; cancel it from the POS.',
      });
    }

    if (row.pos_order_id) {
      try {
        await this.bridge.cancelInPos(row.pos_order_id, row.branch_id, reason);
      } catch (error) {
        throw new ConflictException({
          code: 'DRC_CANNOT_CANCEL',
          message: `The POS refused the cancel: ${errorMessage(error)}`,
        });
      }
    }

    let paymentStatus = row.payment_status;

    if (row.payment_status === 'paid') {
      const charge = await this.db()('drc_payments')
        .withSchema(APP)
        .where({ order_id: row.id, kind: 'charge', status: 'succeeded' })
        .select<{ gateway_ref: string | null }[]>('gateway_ref')
        .first();

      if (charge?.gateway_ref) {
        const refund = await this.gateway.refund(
          charge.gateway_ref,
          money(row.total),
          row.currency_code,
        );

        await this.db()('drc_payments')
          .withSchema(APP)
          .insert({
            order_id: row.id,
            method: 'online',
            kind: 'refund',
            amount: money(row.total),
            currency_code: row.currency_code,
            status: refund.status,
            gateway: refund.gateway,
            gateway_ref: refund.gateway_ref,
            error_code: refund.error_code,
          });

        if (refund.status === 'succeeded') paymentStatus = 'refunded';
      }
    }

    await this.db()('drc_orders')
      .withSchema(APP)
      .where({ id: row.id })
      .update({
        status: reject ? 'rejected' : 'cancelled',
        payment_status: paymentStatus,
        cancelled_at: new Date(),
        cancel_reason: reason.slice(0, 200),
        updated_at: new Date(),
      });
  }

  /* ---------------- staff ---------------- */

  async listForStaff(query: OrdersQueryDto, scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const build = () => {
      const q = this.baseQuery().where('o.branch_id', query.branch_id);

      applyBranchScope(q, 'o.branch_id', scope);

      if (query.status) void q.where('o.status', query.status);
      if (query.unlinked === 'true')
        void q.whereNull('o.pos_order_id').where('o.status', 'placed');

      return q;
    };
    const total = await build()
      .count<{ count: string }[]>('o.id as count')
      .first();
    const rows = await build()
      .orderBy('o.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit)
      .select<OrderRow[]>(ORDER_COLUMNS);

    return {
      page,
      limit,
      total: Number(total?.count ?? 0),
      items: rows.map((r) => ({
        ...this.shape(r, null),
        customer_id: r.customer_id,
        guest_name: r.guest_name,
        guest_phone: r.guest_phone,
        pos_order_id: r.pos_order_id,
        pos_error: r.pos_error,
        pos_attempts: r.pos_attempts,
      })),
    };
  }

  async getForStaff(id: string, scope: DataScope) {
    const row = await this.load(id);

    assertBranchInScope(scope, row.branch_id);

    return {
      ...this.shape(row, await this.linesOf(id)),
      customer_id: row.customer_id,
      guest_name: row.guest_name,
      guest_phone: row.guest_phone,
      pos_order_id: row.pos_order_id,
      pos_error: row.pos_error,
      pos_attempts: row.pos_attempts,
      invoice: await this.invoiceOf(row.pos_order_id),
    };
  }

  /* D16: the cashier's inbox of online orders (status: pending | accepted | rejected | cancelled | all) */
  async listOnline(
    query: { branch_id: string; status?: string; limit?: number },
    scope: DataScope,
  ) {
    assertBranchInScope(scope, query.branch_id);

    const q = this.baseQuery().where('o.branch_id', query.branch_id);
    const status = query.status ?? 'pending';

    if (status === 'pending') {
      void q
        .whereNull('o.pos_order_id')
        .whereIn('o.status', ['placed', 'pending_payment']);
    } else if (status === 'accepted') {
      void q.whereNotNull('o.pos_order_id').where('o.status', 'placed');
    } else if (status !== 'all') {
      void q.where('o.status', status);
    }

    const rows = await q
      .orderBy('o.created_at', 'desc')
      .limit(query.limit ?? 50)
      .select<OrderRow[]>(ORDER_COLUMNS);
    const items = [];

    for (const r of rows) {
      items.push({
        ...this.shape(r, await this.linesOf(r.id)),
        customer: {
          id: r.customer_id,
          name: r.guest_name,
          phone: r.guest_phone,
        },
        guest_name: r.guest_name,
        guest_phone: r.guest_phone,
        pos_order_id: r.pos_order_id,
        pos_error: r.pos_error,
      });
    }

    return { items };
  }

  /* the order row for the accept service */
  async loadForAccept(id: string, scope: DataScope) {
    const row = await this.load(id);

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  async shapeById(id: string) {
    const row = await this.load(id);

    return this.shape(row, await this.linesOf(id));
  }

  async pushForStaff(id: string, scope: DataScope) {
    const row = await this.load(id);

    assertBranchInScope(scope, row.branch_id);

    const result = await this.bridge.push(id);

    return { order_id: id, ...result };
  }
}
