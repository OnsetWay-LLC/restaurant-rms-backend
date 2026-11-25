import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';

import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { DeliveryAccountsService } from '../../accounting/delivery-accounts/delivery-accounts.service';
import { MappingsService as AccountMappingsService } from '../../accounting/mappings/mappings.service';
import { StockMovementsService } from '../../inventory/stock-movements/stock-movements.service';
import { CommissionsService } from '../commissions/commissions.service';
import { first, many, S, TENANT_SCOPE } from '../delivery.db';
import { decryptSecret, isUniqueViolation } from '../delivery.helpers';
import { PlatAdaptersService } from '../platform/plat-adapters.service';

import type {
  AcceptPlatformOrderDto,
  CancelPlatformOrderDto,
  ListPlatformOrdersQueryDto,
  ListWebhookEventsQueryDto,
  ManualPlatformOrderDto,
  RejectPlatformOrderDto,
} from './dto/ops.dto';
import {
  applyScope,
  d,
  DlvEventsService,
  fail,
  loadSettings,
  m4,
  pageOf,
  PLATFORM_OUTBOUND,
  TAX_INVOICE_PORT,
} from './ops.common';
import type {
  Page,
  PlatformOutboundPort,
  TaxInvoicePort,
  Trx,
} from './ops.common';

function txt(v: unknown): string {
  return typeof v === 'string' || typeof v === 'number' ? String(v) : '';
}

export interface NormalizedLine {
  code: string;
  name: string;
  quantity: number;
  unit_price: number | null;
}

export interface NormalizedOrder {
  external_order_id: string;
  external_store_id: string | null;
  placed_at: Date;
  order_type: 'delivery' | 'pickup';
  collection_mode: 'provider_collects' | 'restaurant_collects' | null;
  customer_name: string | null;
  customer_phone: string | null;
  address_text: string | null;
  lines: NormalizedLine[];
  tax_total: number;
  delivery_fee: number;
  discount_total: number;
  promo_campaign_code: string | null;
}

interface ProviderLite {
  id: string;
  code: string;
  name: string;
  is_active: boolean;
  archived_at: Date | null;
  webhook_secret_encrypted: string | null;
}

export interface PlatformOrderRow {
  id: string;
  provider_id: string;
  branch_id: string;
  external_order_id: string;
  status: string;
  collection_mode: string;
  currency_code: string;
  business_date: string;
  items_total: string;
  tax_total: string;
  commission_amount: string;
  commission_tax: string;
  promo_share: string;
  other_fee_share: string;
  expected_net_payout: string;
  unmapped_lines: number;
  stock_effect: string;
  accepted_by: string | null;
  revenue_je_id: string | null;
  order_type: string;
  placed_at: Date;
  [key: string]: unknown;
}

interface LineRow {
  id: string;
  line_no: number;
  external_code: string;
  quantity: string;
  menu_items:
    | {
        menu_item_id: string | null;
        combo_id: string | null;
        quantity: string;
      }[]
    | null;
  mapped: boolean;
}

const BACKOFF_SECONDS = [10, 30, 120, 600, 1800];
const REJECT_NEEDS_NOTE = 'other';

function num(value: unknown, field: string): number {
  const n = typeof value === 'number' ? value : Number(value);

  if (!Number.isFinite(n) || n < 0) {
    fail('DLV_WEBHOOK_PAYLOAD_INVALID', `${field} is not a valid number.`);
  }

  return n;
}

/* default adapter: the "generic" payload documented in the contract */
export function normalizeGeneric(body: Record<string, unknown>): {
  type: string;
  order: NormalizedOrder | null;
  external_order_id: string | null;
  reason: string | null;
  party: string | null;
} {
  const type = typeof body.event_type === 'string' ? body.event_type : '';
  const raw = (body.order ?? {}) as Record<string, unknown>;
  const id =
    typeof raw.id === 'string' || typeof raw.id === 'number'
      ? String(raw.id)
      : null;
  const reason = typeof body.reason === 'string' ? body.reason : null;
  const party = typeof body.party === 'string' ? body.party : null;

  if (type !== 'order.created') {
    return { type, order: null, external_order_id: id, reason, party };
  }

  if (!id) fail('DLV_WEBHOOK_PAYLOAD_INVALID', 'order.id is required.');

  const items = Array.isArray(raw.items)
    ? (raw.items as Record<string, unknown>[])
    : [];

  if (items.length === 0)
    fail('DLV_WEBHOOK_PAYLOAD_INVALID', 'order.items is empty.');

  const totals = (raw.totals ?? {}) as Record<string, unknown>;
  const customer = (raw.customer ?? {}) as Record<string, unknown>;
  const placed = new Date(
    typeof raw.placed_at === 'string' ? raw.placed_at : Date.now(),
  );

  return {
    type,
    external_order_id: id,
    reason,
    party,
    order: {
      external_order_id: id,
      external_store_id: typeof raw.store_id === 'string' ? raw.store_id : null,
      placed_at: Number.isNaN(placed.getTime()) ? new Date() : placed,
      order_type: raw.type === 'pickup' ? 'pickup' : 'delivery',
      collection_mode:
        raw.collection === 'restaurant'
          ? 'restaurant_collects'
          : raw.collection === 'provider'
            ? 'provider_collects'
            : null,
      customer_name: typeof customer.name === 'string' ? customer.name : null,
      customer_phone:
        typeof customer.phone === 'string' ? customer.phone : null,
      address_text: typeof raw.address === 'string' ? raw.address : null,
      lines: items.map((it) => ({
        code: txt(it.code),
        name: txt(it.name) || txt(it.code),
        quantity: num(it.quantity, 'quantity'),
        unit_price:
          it.unit_price === undefined ? null : num(it.unit_price, 'unit_price'),
      })),
      tax_total: totals.tax === undefined ? 0 : num(totals.tax, 'totals.tax'),
      delivery_fee:
        totals.delivery_fee === undefined
          ? 0
          : num(totals.delivery_fee, 'totals.delivery_fee'),
      discount_total:
        totals.discount === undefined
          ? 0
          : num(totals.discount, 'totals.discount'),
      promo_campaign_code:
        typeof raw.promo_code === 'string' ? raw.promo_code : null,
    },
  };
}

@Injectable()
export class DlvPlatformOrdersService {
  private readonly logger = new Logger(DlvPlatformOrdersService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly commissions: CommissionsService,
    private readonly stock: StockMovementsService,
    private readonly posting: PostingService,
    private readonly accountMappings: AccountMappingsService,
    private readonly deliveryAccounts: DeliveryAccountsService,
    private readonly events: DlvEventsService,
    @Inject(PLATFORM_OUTBOUND) private readonly outbound: PlatformOutboundPort,
    @Inject(TAX_INVOICE_PORT) private readonly taxPort: TaxInvoicePort,
    private readonly adapters: PlatAdaptersService,
  ) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ webhook ----------------------------- */

  async ingestWebhook(
    providerId: string,
    raw: Buffer | undefined,
    body: Record<string, unknown>,
    signature: string | undefined,
    eventIdHeader: string | undefined,
    headers: Record<string, string | string[] | undefined> = {},
  ) {
    const provider = await first<ProviderLite>(
      this.db
        .from(`${S}.dlv_providers`)
        .select(
          'id',
          'code',
          'name',
          'is_active',
          'archived_at',
          'webhook_secret_encrypted',
        )
        .where({ id: providerId }),
    );

    if (!provider || provider.archived_at || !provider.is_active) {
      throw new NotFoundException({
        code: 'DLV_PROVIDER_NOT_FOUND',
        message: 'Provider was not found.',
      });
    }

    if (!provider.webhook_secret_encrypted) {
      throw new UnauthorizedException({
        code: 'DLV_WEBHOOK_SECRET_NOT_SET',
        message: 'The webhook secret of this provider is not configured.',
      });
    }

    const text = raw ? raw.toString('utf8') : JSON.stringify(body);
    const sha = createHash('sha256').update(text).digest('hex');
    const expected = createHmac(
      'sha256',
      decryptSecret(provider.webhook_secret_encrypted),
    )
      .update(text)
      .digest('hex');
    const given = (signature ?? '')
      .replace(/^sha256=/i, '')
      .trim()
      .toLowerCase();
    const adapterCheck = await this.adapters.verifyInbound(
      provider.id,
      decryptSecret(provider.webhook_secret_encrypted),
      text,
      headers,
      body,
    );
    const valid =
      adapterCheck.mode === 'adapter'
        ? adapterCheck.valid
        : given.length === expected.length &&
          timingSafeEqual(Buffer.from(given), Buffer.from(expected));

    if (!valid) {
      await this.db('dlv_webhook_events')
        .withSchema(S)
        .insert({
          provider_id: provider.id,
          event_key: `bad:${sha}:${Date.now()}`,
          signature_valid: false,
          payload: JSON.stringify({
            note: 'payload not stored: bad signature',
          }),
          status: 'rejected',
          error: 'bad signature',
        });

      throw new UnauthorizedException({
        code: 'DLV_WEBHOOK_BAD_SIGNATURE',
        message: 'The signature does not match.',
      });
    }

    const key = (
      eventIdHeader ??
      adapterCheck.event_key ??
      (typeof body.event_id === 'string' ? body.event_id : null) ??
      sha
    ).slice(0, 150);
    const inserted = await this.db('dlv_webhook_events')
      .withSchema(S)
      .insert({
        provider_id: provider.id,
        event_key: key,
        event_type:
          typeof body.event_type === 'string'
            ? body.event_type.slice(0, 40)
            : null,
        signature_valid: true,
        payload: JSON.stringify(body),
      })
      .onConflict(['provider_id', 'event_key'])
      .ignore()
      .returning<{ id: string }[]>('id');

    if (inserted.length === 0) {
      const existing = await first<{ id: string; status: string }>(
        this.db
          .from(`${S}.dlv_webhook_events`)
          .select('id', 'status')
          .where({ provider_id: provider.id, event_key: key }),
      );

      return {
        received: true,
        duplicate: true,
        event_id: existing?.id ?? null,
        status: existing?.status ?? null,
      };
    }

    const eventId = inserted[0].id;

    // processed after the answer is sent (no queue in this backend)
    setImmediate(() => {
      void this.processEvent(eventId);
    });

    return {
      received: true,
      duplicate: false,
      event_id: eventId,
      status: 'received',
    };
  }

  async processEvent(eventId: string): Promise<void> {
    const event = await first<{
      id: string;
      provider_id: string;
      payload: Record<string, unknown>;
      attempts: number;
    }>(
      this.db
        .from(`${S}.dlv_webhook_events`)
        .select('id', 'provider_id', 'payload', 'attempts')
        .where({ id: eventId }),
    );

    if (!event) return;

    try {
      const external = await this.adapters.normalizeFor(
        event.provider_id,
        event.payload,
      );
      const normalized = external ?? normalizeGeneric(event.payload);
      let result: Record<string, unknown> = { ignored: normalized.type };

      if (normalized.type === 'order.created' && normalized.order) {
        const id = await this.createFromNormalized(
          event.provider_id,
          normalized.order,
          'webhook',
          null,
          null,
          null,
        );

        result = { platform_order_id: id };
      } else if (
        (normalized.type === 'order.cancelled' ||
          normalized.type === 'order.returned') &&
        normalized.external_order_id
      ) {
        const order = await first<{ id: string }>(
          this.db.from(`${S}.dlv_platform_orders`).select('id').where({
            provider_id: event.provider_id,
            external_order_id: normalized.external_order_id,
          }),
        );

        if (!order)
          fail('DLV_PLATFORM_ORDER_NOT_FOUND', 'Cancelled order is unknown.');

        result = await this.applyCancel(
          order.id,
          normalized.reason ?? 'cancelled by platform',
          normalized.party === 'customer' ? 'customer' : 'provider',
          null,
        );
      } else if (
        external &&
        (external.type === 'order.status' || external.type === 'order.rated')
      ) {
        result = await this.adapters.handleExtra(event.provider_id, external);
      }

      await this.db('dlv_webhook_events')
        .withSchema(S)
        .where({ id: eventId })
        .update({
          status: 'processed',
          result: JSON.stringify(result),
          processed_at: new Date(),
          error: null,
        });
    } catch (error) {
      const attempts = event.attempts + 1;
      const dead = attempts >= BACKOFF_SECONDS.length;
      const message = error instanceof Error ? error.message : 'unknown error';

      this.logger.warn(
        `Webhook event ${eventId} failed (${attempts}): ${message}`,
      );
      await this.db('dlv_webhook_events')
        .withSchema(S)
        .where({ id: eventId })
        .update({
          status: dead ? 'dead_letter' : 'failed',
          attempts,
          error: message.slice(0, 500),
          next_attempt_at: dead
            ? null
            : new Date(Date.now() + BACKOFF_SECONDS[attempts - 1] * 1000),
        });
    }
  }

  async retryDueEvents(): Promise<number> {
    const due = await many<{ id: string }>(
      this.db
        .from(`${S}.dlv_webhook_events`)
        .select('id')
        .where({ status: 'failed' })
        .where('next_attempt_at', '<=', new Date())
        .limit(20),
    );

    for (const e of due) await this.processEvent(e.id);

    return due.length;
  }

  async retryEvent(id: string) {
    await this.db('dlv_webhook_events')
      .withSchema(S)
      .where({ id })
      .whereIn('status', ['failed', 'dead_letter'])
      .update({ status: 'failed', attempts: 0, next_attempt_at: new Date() });
    await this.processEvent(id);

    return first<Record<string, unknown>>(
      this.db.from(`${S}.dlv_webhook_events`).select('*').where({ id }),
    );
  }

  async listEvents(
    query: ListWebhookEventsQueryDto,
  ): Promise<Page<Record<string, unknown>>> {
    const { page, limit, offset } = pageOf(query.page, query.limit);
    const base = this.db.from(`${S}.dlv_webhook_events`);

    if (query.provider_id) void base.where({ provider_id: query.provider_id });
    if (query.status) void base.whereIn('status', query.status.split(','));

    const total = await first<{ count: string }>(
      base.clone().count('id as count'),
    );
    const items = await many<Record<string, unknown>>(
      base
        .clone()
        .select('*')
        .orderBy('received_at', 'desc')
        .limit(limit)
        .offset(offset),
    );

    return { items, total: Number(total?.count ?? 0), page, limit };
  }

  /* ------------------------------ manual ----------------------------- */

  async createManual(
    dto: ManualPlatformOrderDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);

    const canOverride = hasPermissionForBranch(
      user.authorization.assignments,
      'delivery.provider_order.price_override',
      dto.branch_id,
    );
    const normalized: NormalizedOrder = {
      external_order_id: dto.provider_order_id,
      external_store_id: null,
      placed_at: new Date(dto.placed_at),
      order_type: dto.order_type ?? 'delivery',
      collection_mode: dto.collection_mode,
      customer_name: dto.customer_name ?? null,
      customer_phone: dto.customer_phone ?? null,
      address_text: dto.address_text ?? null,
      lines: dto.lines.map((l) => ({
        code: l.external_code,
        name: l.name ?? l.external_code,
        quantity: l.quantity,
        unit_price: l.unit_price ?? null,
      })),
      tax_total: dto.tax_total ?? 0,
      delivery_fee: dto.delivery_fee ?? 0,
      discount_total: dto.discount_total ?? 0,
      promo_campaign_code: dto.promo_campaign_code ?? null,
    };
    const existing = await first<{ id: string }>(
      this.db.from(`${S}.dlv_platform_orders`).select('id').where({
        provider_id: dto.provider_id,
        external_order_id: dto.provider_order_id,
      }),
    );

    if (existing) {
      throw new ConflictException({
        code: 'DLV_PLATFORM_ORDER_EXISTS',
        message: 'This platform order was already entered.',
        platform_order_id: existing.id,
      });
    }

    const id = await this.createFromNormalized(
      dto.provider_id,
      normalized,
      'manual',
      user.claims.sub,
      dto.branch_id,
      canOverride,
    );

    return this.get(id, scope);
  }

  /* shared by webhook and manual entry (same financial engine) */
  async createFromNormalized(
    providerId: string,
    n: NormalizedOrder,
    mode: 'webhook' | 'manual',
    userId: string | null,
    branchOverride: string | null,
    canOverridePrice: boolean | null,
  ): Promise<string> {
    const provider = await first<{ id: string; code: string }>(
      this.db
        .from(`${S}.dlv_providers`)
        .select('id', 'code')
        .where({ id: providerId, is_active: true }),
    );

    if (!provider) fail('DLV_PROVIDER_NOT_FOUND', 'Provider is not active.');

    const link = branchOverride
      ? await first<{ branch_id: string }>(
          this.db.from(`${S}.dlv_provider_branches`).select('branch_id').where({
            provider_id: providerId,
            branch_id: branchOverride,
            is_active: true,
          }),
        )
      : await first<{ branch_id: string }>(
          this.db.from(`${S}.dlv_provider_branches`).select('branch_id').where({
            provider_id: providerId,
            external_store_id: n.external_store_id,
            is_active: true,
          }),
        );

    if (!link)
      fail(
        'DLV_PROVIDER_BRANCH_NOT_LINKED',
        'The platform store is not linked to a branch.',
      );

    const branchId = link.branch_id;
    const branch = await first<{ currency_code: string }>(
      this.db
        .from(`${S}.branches`)
        .select('currency_code')
        .where({ id: branchId }),
    );
    const date = n.placed_at.toISOString().slice(0, 10);
    const terms = await first<{
      collection_mode: string;
      commission_tax_treatment: string;
      commission_tax_rate: string;
      price_tolerance: string;
    }>(
      this.db
        .from(`${S}.dlv_provider_terms`)
        .select(
          'collection_mode',
          'commission_tax_treatment',
          'commission_tax_rate',
          'price_tolerance',
        )
        .where({ provider_id: providerId })
        .where('effective_from', '<=', date)
        .where((w) => {
          void w.whereNull('effective_to').orWhere('effective_to', '>=', date);
        })
        .orderBy('effective_from', 'desc'),
    );
    const tolerance = d(terms?.price_tolerance ?? '0.01');
    const lines: {
      n: NormalizedLine;
      price: Decimal;
      list: Decimal | null;
      mismatch: boolean;
      mapping_id: string | null;
      items:
        | {
            menu_item_id: string | null;
            combo_id: string | null;
            quantity: string;
          }[]
        | null;
    }[] = [];

    for (const line of n.lines) {
      const mapping = await first<{ id: string }>(
        this.db
          .from(`${S}.dlv_menu_mappings`)
          .select('id')
          .where({
            provider_id: providerId,
            kind: 'item',
            provider_code: line.code,
            status: 'active',
          })
          .where((w) => {
            void w.where('branch_id', branchId).orWhereNull('branch_id');
          })
          .orderByRaw('branch_id IS NULL ASC')
          .limit(1),
      );
      const items = mapping
        ? await many<{
            menu_item_id: string | null;
            combo_id: string | null;
            quantity: string;
          }>(
            this.db
              .from(`${S}.dlv_menu_mapping_items`)
              .select('menu_item_id', 'combo_id', 'quantity')
              .where({ mapping_id: mapping.id })
              .orderBy('sort_order'),
          )
        : null;
      const single =
        items &&
        items.length === 1 &&
        items[0].menu_item_id &&
        d(items[0].quantity).eq(1)
          ? items[0].menu_item_id
          : null;
      const list = single
        ? await first<{ price: string }>(
            this.db
              .from(`${S}.dlv_price_list_items as i`)
              .join(`${S}.dlv_price_lists as l`, 'l.id', 'i.price_list_id')
              .select('i.price')
              .where({
                'l.provider_id': providerId,
                'l.status': 'published',
                'i.menu_item_id': single,
              })
              .where((w) => {
                void w
                  .where('l.branch_id', branchId)
                  .orWhereNull('l.branch_id');
              })
              .orderByRaw('l.branch_id IS NULL ASC')
              .limit(1),
          )
        : undefined;
      const listPrice = list ? d(list.price) : null;
      let price: Decimal;

      if (line.unit_price === null) {
        if (!listPrice)
          fail(
            'DLV_PRICE_MISSING',
            `No price for ${line.code}: no price list entry.`,
            { code: line.code },
          );
        price = listPrice;
      } else {
        price = d(line.unit_price);
      }

      const mismatch =
        listPrice !== null && price.minus(listPrice).abs().gt(tolerance);

      if (mismatch && mode === 'manual' && !canOverridePrice) {
        fail(
          'DLV_PRICE_OVERRIDE_FORBIDDEN',
          `Price of ${line.code} differs from the price list.`,
          {
            code: line.code,
            list_price: m4(listPrice),
          },
        );
      }

      lines.push({
        n: line,
        price,
        list: listPrice,
        mismatch,
        mapping_id: mapping?.id ?? null,
        items,
      });
    }

    const itemsTotal = lines.reduce(
      (s, l) => s.plus(l.price.mul(l.n.quantity)),
      d(0),
    );
    const tax = d(n.tax_total);
    const sim = await this.commissions.simulate(
      providerId,
      {
        branch_id: branchId,
        order_type: n.order_type,
        date,
        delivery_fee: n.delivery_fee,
        lines: lines.map((l) => {
          const total = l.price.mul(l.n.quantity);
          const lineTax = itemsTotal.isZero()
            ? d(0)
            : tax.mul(total).div(itemsTotal);
          const single =
            l.items && l.items.length === 1 ? l.items[0].menu_item_id : null;

          return {
            ...(single ? { menu_item_id: single } : {}),
            amount: total.minus(lineTax).toDecimalPlaces(4).toNumber(),
            tax_amount: lineTax.toDecimalPlaces(4).toNumber(),
          };
        }),
        fees: [
          ...(n.discount_total > 0
            ? [
                {
                  fee_type: 'promo_discount' as const,
                  amount: n.discount_total,
                  ...(n.promo_campaign_code
                    ? { campaign_code: n.promo_campaign_code }
                    : {}),
                },
              ]
            : []),
          ...(n.delivery_fee > 0
            ? [{ fee_type: 'delivery_fee' as const, amount: n.delivery_fee }]
            : []),
        ],
      },
      TENANT_SCOPE,
    );
    const commission = d(sim.expected_commission);
    const commissionTax =
      terms?.commission_tax_treatment === 'taxable'
        ? commission.mul(terms.commission_tax_rate).div(100)
        : d(0);
    const promoShare = sim.fee_lines
      .filter((f) => f.fee_type === 'promo_discount')
      .reduce((s, f) => s.plus(f.restaurant_amount), d(0));
    const otherShare = d(sim.restaurant_fee_share).minus(promoShare);
    const net = itemsTotal
      .minus(commission)
      .minus(commissionTax)
      .minus(promoShare)
      .minus(otherShare);
    const settings = await loadSettings(this.db);
    const unmapped = lines.filter((l) => !l.mapping_id).length;

    try {
      const id = await this.db.transaction(async (trx) => {
        const [row] = await trx('dlv_platform_orders')
          .withSchema(S)
          .insert({
            provider_id: providerId,
            branch_id: branchId,
            external_order_id: n.external_order_id,
            external_store_id: n.external_store_id,
            ingestion_mode: mode,
            order_type: n.order_type,
            collection_mode:
              n.collection_mode ??
              terms?.collection_mode ??
              'provider_collects',
            currency_code: branch?.currency_code ?? 'JOD',
            business_date: date,
            placed_at: n.placed_at,
            accept_deadline: new Date(
              Date.now() + settings.platform_accept_timeout_seconds * 1000,
            ),
            customer_name: n.customer_name,
            customer_phone: n.customer_phone,
            address_text: n.address_text,
            items_total: m4(itemsTotal),
            tax_total: m4(tax),
            delivery_fee: m4(n.delivery_fee),
            discount_total: m4(n.discount_total),
            promo_campaign_code: n.promo_campaign_code,
            commission_amount: m4(commission),
            commission_tax: m4(commissionTax),
            promo_share: m4(promoShare),
            other_fee_share: m4(otherShare),
            expected_net_payout: m4(net),
            breakdown: JSON.stringify({ simulation: sim }),
            unmapped_lines: unmapped,
            price_mismatch_lines: lines.filter((l) => l.mismatch).length,
            created_by: userId,
          })
          .returning<{ id: string }[]>('id');

        let no = 0;

        for (const l of lines) {
          no += 1;
          await trx('dlv_platform_order_lines')
            .withSchema(S)
            .insert({
              order_id: row.id,
              line_no: no,
              external_code: l.n.code,
              name: l.n.name,
              quantity: m4(l.n.quantity),
              unit_price: m4(l.price),
              line_total: m4(l.price.mul(l.n.quantity)),
              list_price: l.list ? m4(l.list) : null,
              price_mismatch: l.mismatch,
              mapped: l.mapping_id !== null,
              mapping_id: l.mapping_id,
              menu_items: l.items ? JSON.stringify(l.items) : null,
            });
        }

        return row.id;
      });

      this.events.emit({
        kind: 'platform.order.changed',
        order_id: id,
        branch_id: branchId,
        status: 'pending_acceptance',
        driver_id: null,
        at: new Date().toISOString(),
      });

      return id;
    } catch (error) {
      if (isUniqueViolation(error)) {
        const existing = await first<{ id: string }>(
          this.db.from(`${S}.dlv_platform_orders`).select('id').where({
            provider_id: providerId,
            external_order_id: n.external_order_id,
          }),
        );

        if (existing && mode === 'webhook') return existing.id;

        throw new ConflictException({
          code: 'DLV_PLATFORM_ORDER_EXISTS',
          message: 'This platform order was already entered.',
          platform_order_id: existing?.id ?? null,
        });
      }

      throw error;
    }
  }

  /* ------------------------------ reads ----------------------------- */

  async list(
    query: ListPlatformOrdersQueryDto,
    scope: DataScope,
  ): Promise<Page<PlatformOrderRow>> {
    const { page, limit, offset } = pageOf(query.page, query.limit);
    const base = this.db.from(`${S}.dlv_platform_orders as o`);

    applyScope(base, scope, 'o.branch_id');
    if (query.provider_id) void base.where('o.provider_id', query.provider_id);
    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
      void base.where('o.branch_id', query.branch_id);
    }
    if (query.status) void base.whereIn('o.status', query.status.split(','));
    if (query.from) void base.where('o.business_date', '>=', query.from);
    if (query.to) void base.where('o.business_date', '<=', query.to);

    const total = await first<{ count: string }>(
      base.clone().count('o.id as count'),
    );
    const items = await many<PlatformOrderRow>(
      base
        .clone()
        .select('o.*')
        .orderBy('o.placed_at', 'desc')
        .limit(limit)
        .offset(offset),
    );

    return { items, total: Number(total?.count ?? 0), page, limit };
  }

  async load(id: string, db: Knex | Trx = this.db): Promise<PlatformOrderRow> {
    const row = await first<PlatformOrderRow>(
      db.from(`${S}.dlv_platform_orders`).select('*').where({ id }),
    );

    if (!row) {
      throw new NotFoundException({
        code: 'DLV_PLATFORM_ORDER_NOT_FOUND',
        message: 'Platform order was not found.',
      });
    }

    return row;
  }

  async get(id: string, scope: DataScope) {
    const order = await this.load(id);

    assertBranchInScope(scope, order.branch_id);

    return {
      ...order,
      lines: await many<Record<string, unknown>>(
        this.db
          .from(`${S}.dlv_platform_order_lines`)
          .select('*')
          .where({ order_id: id })
          .orderBy('line_no'),
      ),
      tax_invoice:
        (await first<Record<string, unknown>>(
          this.db
            .from(`${S}.dlv_tax_invoices`)
            .select('*')
            .where({ platform_order_id: id }),
        )) ?? null,
    };
  }

  /* ------------------------------ accept / reject ----------------------------- */

  async accept(
    id: string,
    dto: AcceptPlatformOrderDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const settings = await loadSettings(this.db);

    await this.db.transaction(async (trx) => {
      const order = await this.lockPlatform(trx, id);

      assertBranchInScope(scope, order.branch_id);

      if (order.status !== 'pending_acceptance') {
        throw new ConflictException({
          code: 'DLV_PO_INVALID_STATE',
          message: `The order is ${order.status}.`,
        });
      }

      if (order.unmapped_lines > 0 && !dto.force_unmapped) {
        fail(
          'DLV_UNMAPPED_ITEMS',
          'Some platform items are not mapped to menu items.',
          {
            unmapped_lines: order.unmapped_lines,
          },
        );
      }

      const load = await first<{ n: string }>(
        trx
          .from(`${S}.dlv_platform_orders`)
          .count('id as n')
          .where({ branch_id: order.branch_id })
          .whereIn('status', ['confirmed', 'preparing']),
      );
      const prep =
        dto.prep_minutes ??
        settings.default_prep_minutes + Math.min(30, Number(load?.n ?? 0));
      const moved = await this.consumeStock(trx, order, user, scope);

      await trx('dlv_platform_orders')
        .withSchema(S)
        .where({ id })
        .update({
          status: 'confirmed',
          accepted_at: new Date(),
          accepted_by: user.claims.sub,
          prep_minutes: prep,
          ready_by: new Date(Date.now() + prep * 60000),
          stock_effect: moved > 0 ? 'consumed' : 'none',
          updated_at: new Date(),
        });

      const provider = await first<{ code: string }>(
        trx
          .from(`${S}.dlv_providers`)
          .select('code')
          .where({ id: order.provider_id }),
      );

      this.outbound.accepted(
        provider?.code ?? '',
        order.external_order_id,
        prep,
      );
    });

    this.emitPo(id, 'confirmed');

    return this.get(id, scope);
  }

  async reject(
    id: string,
    dto: RejectPlatformOrderDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    if (dto.reason === REJECT_NEEDS_NOTE && !dto.note) {
      fail(
        'DLV_REJECT_NOTE_REQUIRED',
        'A note is required when the reason is other.',
      );
    }

    await this.db.transaction(async (trx) => {
      const order = await this.lockPlatform(trx, id);

      assertBranchInScope(scope, order.branch_id);

      if (order.status !== 'pending_acceptance') {
        throw new ConflictException({
          code: 'DLV_PO_INVALID_STATE',
          message: `The order is ${order.status}.`,
        });
      }

      await trx('dlv_platform_orders')
        .withSchema(S)
        .where({ id })
        .update({
          status: 'rejected',
          reject_reason: dto.reason,
          reject_note: dto.note ?? null,
          commission_amount: '0.0000',
          commission_tax: '0.0000',
          promo_share: '0.0000',
          other_fee_share: '0.0000',
          expected_net_payout: '0.0000',
          settlement_status: 'void',
          updated_at: new Date(),
        });

      const provider = await first<{ code: string }>(
        trx
          .from(`${S}.dlv_providers`)
          .select('code')
          .where({ id: order.provider_id }),
      );

      this.outbound.rejected(
        provider?.code ?? '',
        order.external_order_id,
        dto.reason,
      );
    });
    void user;
    this.emitPo(id, 'rejected');

    return this.get(id, scope);
  }

  async progress(
    id: string,
    to: 'preparing' | 'ready' | 'picked_up' | 'delivered',
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const next: Record<string, string[]> = {
      confirmed: ['preparing', 'ready'],
      preparing: ['ready'],
      ready: ['picked_up', 'delivered'],
      picked_up: ['delivered'],
    };

    await this.db.transaction(async (trx) => {
      const order = await this.lockPlatform(trx, id);

      assertBranchInScope(scope, order.branch_id);

      if (!(next[order.status] ?? []).includes(to)) {
        fail(
          'DLV_INVALID_TRANSITION',
          `Cannot move a ${order.status} platform order to ${to}.`,
          {
            current: order.status,
            allowed: next[order.status] ?? [],
          },
        );
      }

      await trx('dlv_platform_orders')
        .withSchema(S)
        .where({ id })
        .update({
          status: to,
          updated_at: new Date(),
          ...(to === 'delivered' ? { delivered_at: new Date() } : {}),
        });

      if (to === 'ready' || to === 'picked_up') {
        const provider = await first<{ code: string }>(
          trx
            .from(`${S}.dlv_providers`)
            .select('code')
            .where({ id: order.provider_id }),
        );

        if (to === 'ready')
          this.outbound.ready?.(provider?.code ?? '', order.external_order_id);
        else
          this.outbound.dispatched?.(
            provider?.code ?? '',
            order.external_order_id,
          );
      }

      if (to === 'delivered') {
        await this.postRevenue(
          trx,
          { ...order, status: 'delivered' },
          user.claims.sub,
        );
        await this.requestTaxInvoice(trx, order);
      }
    });
    this.emitPo(id, to);

    return this.get(id, scope);
  }

  async cancelByStaff(
    id: string,
    dto: CancelPlatformOrderDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const order = await this.load(id);

    assertBranchInScope(scope, order.branch_id);

    const result = await this.applyCancel(
      id,
      dto.reason,
      dto.party ?? 'restaurant',
      user.claims.sub,
    );

    return { result, order: await this.get(id, scope) };
  }

  /*
   * FR-DLV-017 — platform (or staff) cancellation by stage.
   * Not yet cooked: stock goes back. Cooked or on its way: the food stays
   * issued (waste) and the cost is for the party that caused the cancel.
   * Delivered: never cancelled; becomes a post-delivery dispute.
   */
  async applyCancel(
    id: string,
    reason: string,
    party: string,
    actor: string | null,
  ): Promise<Record<string, unknown>> {
    return this.db.transaction(async (trx) => {
      const order = await this.lockPlatform(trx, id);

      if (['cancelled', 'rejected', 'expired'].includes(order.status)) {
        return { already: order.status };
      }

      if (order.status === 'delivered') {
        await trx('dlv_platform_orders').withSchema(S).where({ id }).update({
          post_delivery_dispute: true,
          cancel_reason: reason,
          cancel_party: party,
        });
        await trx('dlv_recon_items')
          .withSchema(S)
          .insert({
            provider_id: order.provider_id,
            branch_id: order.branch_id,
            platform_order_id: id,
            external_order_id: order.external_order_id,
            diff_type: 'post_delivery_cancel',
            expected_amount: order.expected_net_payout,
            actual_amount: '0.0000',
            diff_amount: m4(d(order.expected_net_payout).negated()),
            resolution_note: reason,
          });

        return { disputed: true };
      }

      const stage: Record<string, string> = {
        pending_acceptance: 'before_accept',
        confirmed: 'accepted_not_started',
        preparing: 'in_preparation',
        ready: 'ready',
        picked_up: 'picked_up',
      };
      const early = ['pending_acceptance', 'confirmed'].includes(order.status);
      let stockEffect = order.stock_effect;

      if (order.stock_effect === 'consumed') {
        stockEffect = early ? 'returned' : 'kept_as_waste';

        if (early)
          await this.returnStock(
            trx,
            id,
            `Platform cancel ${order.external_order_id}`,
            actor ?? order.accepted_by,
          );
      }

      await trx('dlv_platform_orders')
        .withSchema(S)
        .where({ id })
        .update({
          status: 'cancelled',
          cancel_stage: stage[order.status] ?? null,
          cancel_party: party,
          cancel_reason: reason,
          cancelled_at: new Date(),
          stock_effect: stockEffect,
          commission_amount: '0.0000',
          commission_tax: '0.0000',
          promo_share: '0.0000',
          other_fee_share: '0.0000',
          expected_net_payout: '0.0000',
          settlement_status: 'void',
          updated_at: new Date(),
        });

      const provider = await first<{ code: string }>(
        trx
          .from(`${S}.dlv_providers`)
          .select('code')
          .where({ id: order.provider_id }),
      );

      if (actor)
        this.outbound.cancelled(
          provider?.code ?? '',
          order.external_order_id,
          reason,
        );

      return {
        cancelled: true,
        stage: stage[order.status] ?? null,
        stock_effect: stockEffect,
        responsible: party,
      };
    });
  }

  async expireOverdue(): Promise<number> {
    const rows = await many<{ id: string }>(
      this.db
        .from(`${S}.dlv_platform_orders`)
        .select('id')
        .where({ status: 'pending_acceptance' })
        .where('accept_deadline', '<', new Date()),
    );

    for (const r of rows) {
      await this.db('dlv_platform_orders')
        .withSchema(S)
        .where({ id: r.id, status: 'pending_acceptance' })
        .update({
          status: 'expired',
          settlement_status: 'void',
          updated_at: new Date(),
        });
      this.emitPo(r.id, 'expired');
    }

    return rows.length;
  }

  private emitPo(id: string, status: string): void {
    void first<{ branch_id: string }>(
      this.db
        .from(`${S}.dlv_platform_orders`)
        .select('branch_id')
        .where({ id }),
    ).then((row) => {
      if (row) {
        this.events.emit({
          kind: 'platform.order.changed',
          order_id: id,
          branch_id: row.branch_id,
          status,
          driver_id: null,
          at: new Date().toISOString(),
        });
      }
    });
  }

  private async lockPlatform(trx: Trx, id: string): Promise<PlatformOrderRow> {
    const row = await first<PlatformOrderRow>(
      trx
        .from(`${S}.dlv_platform_orders`)
        .select('*')
        .where({ id })
        .forUpdate(),
    );

    if (!row) {
      throw new NotFoundException({
        code: 'DLV_PLATFORM_ORDER_NOT_FOUND',
        message: 'Platform order was not found.',
      });
    }

    return row;
  }

  /* ------------------------------ stock ----------------------------- */

  private async salesWarehouse(
    trx: Trx,
    branchId: string,
  ): Promise<string | null> {
    const setting = await first<{ sales_warehouse_id: string | null }>(
      trx
        .from(`${S}.pos_branch_settings`)
        .select('sales_warehouse_id')
        .where({ branch_id: branchId }),
    );

    if (setting?.sales_warehouse_id) return setting.sales_warehouse_id;

    const candidates = await many<{ id: string; storage_kind: string }>(
      trx
        .from(`${S}.warehouses`)
        .select('id', 'storage_kind')
        .where({
          branch_id: branchId,
          status: 'active',
          is_active: true,
          warehouse_type: 'child',
        })
        .whereIn('storage_kind', ['kitchen_prep', 'general']),
    );
    const kitchen = candidates.filter((w) => w.storage_kind === 'kitchen_prep');
    const pool = kitchen.length > 0 ? kitchen : candidates;

    return pool.length === 1 ? pool[0].id : null;
  }

  /* issues the recipe ingredients of the mapped menu items; returns movements */
  private async consumeStock(
    trx: Trx,
    order: PlatformOrderRow,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<number> {
    const lines = await many<LineRow>(
      trx
        .from(`${S}.dlv_platform_order_lines`)
        .select(
          'id',
          'line_no',
          'external_code',
          'quantity',
          'menu_items',
          'mapped',
        )
        .where({ order_id: order.id }),
    );
    let count = 0;
    let warehouse: string | null | undefined;

    for (const line of lines) {
      for (const mi of line.menu_items ?? []) {
        if (!mi.menu_item_id) continue;

        const ingredients = await this.portion(
          trx,
          mi.menu_item_id,
          order.branch_id,
        );

        if (ingredients.length === 0) continue;

        if (warehouse === undefined)
          warehouse = await this.salesWarehouse(trx, order.branch_id);

        if (!warehouse) {
          throw new ConflictException({
            code: 'POS_NO_SALES_WAREHOUSE',
            message:
              'Choose the warehouse this branch sells from (PUT /pos/branch-settings/:branchId).',
          });
        }

        for (const ing of ingredients) {
          const qty = ing.qty
            .mul(line.quantity)
            .mul(mi.quantity)
            .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

          if (!qty.gt(0)) continue;

          const rows = await this.stock.postDocumentMovement(
            trx,
            {
              item_id: ing.id,
              warehouse_id: warehouse,
              movement_type: 'issue',
              qty: qty.toNumber(),
              uom_id: ing.uom_id,
              source_type: 'dlv_platform',
              source_ref_id: randomUUID(),
              reason: `Platform order ${order.external_order_id}`.slice(0, 500),
            },
            user.claims.sub,
            scope,
            user.authorization.assignments,
          );

          for (const r of rows) {
            await trx('dlv_platform_order_stock')
              .withSchema(S)
              .insert({
                order_id: order.id,
                movement_id: r.id,
                inventory_item_id: ing.id,
                qty: qty.toFixed(4),
              });
            count += 1;
          }
        }
      }
    }

    return count;
  }

  private async portion(
    trx: Trx,
    menuItemId: string,
    branchId: string,
  ): Promise<{ id: string; uom_id: string; qty: Decimal }[]> {
    const recipes = await many<{
      id: string;
      branch_id: string | null;
      current_version_id: string;
      yield_qty: string;
    }>(
      trx
        .from(`${S}.rcp_recipes as r`)
        .join(`${S}.rcp_recipe_versions as v`, 'v.id', 'r.current_version_id')
        .where({
          'r.recipe_type': 'menu',
          'r.status': 'active',
          'r.menu_item_id': menuItemId,
        })
        .where((w) => {
          void w.where('r.branch_id', branchId).orWhereNull('r.branch_id');
        })
        .select('r.id', 'r.branch_id', 'r.current_version_id', 'v.yield_qty'),
    );
    const recipe = recipes.find((r) => r.branch_id === branchId) ?? recipes[0];

    if (!recipe) return [];

    const rows = await many<{
      inventory_item_id: string;
      base_qty: string;
      base_uom_id: string;
    }>(
      trx
        .from(`${S}.rcp_recipe_ingredients as g`)
        .join(`${S}.inv_items as i`, 'i.id', 'g.inventory_item_id')
        .where({
          'g.version_id': recipe.current_version_id,
          'g.is_optional': false,
        })
        .select('g.inventory_item_id', 'g.base_qty', 'i.base_uom_id'),
    );

    return rows.map((r) => ({
      id: r.inventory_item_id,
      uom_id: r.base_uom_id,
      qty: d(r.base_qty).div(recipe.yield_qty),
    }));
  }

  private async returnStock(
    trx: Trx,
    orderId: string,
    reason: string,
    actor: string | null,
  ): Promise<void> {
    if (!actor) return;

    const links = await many<{ id: string; movement_id: string }>(
      trx
        .from(`${S}.dlv_platform_order_stock`)
        .select('id', 'movement_id')
        .where({ order_id: orderId })
        .whereNull('reversed_at'),
    );

    for (const link of links) {
      const reversal = await this.stock.postInternalReversal(
        trx,
        link.movement_id,
        reason.slice(0, 500),
        actor,
      );

      await trx('dlv_platform_order_stock')
        .withSchema(S)
        .where({ id: link.id })
        .update({
          reversed_movement_id: reversal[0]?.id ?? null,
          reversed_at: new Date(),
        });
    }
  }

  /* ------------------------------ accounting + tax ----------------------------- */

  /*
   * BR-DLV-16: revenue at the gross value; the commission is booked at
   * settlement as its own expense. A failure never blocks the delivery:
   * it is stored in revenue_post_error and can be retried.
   */
  async postRevenue(
    trx: Trx,
    order: PlatformOrderRow,
    userId: string | null,
  ): Promise<void> {
    if (order.revenue_je_id) return;

    try {
      await trx.transaction(async (sp) => {
        const accounts = await this.deliveryAccounts.requireForBranch(
          sp,
          order.provider_id,
          order.branch_id,
          userId,
        );
        const sales = await this.accountMappings.resolveAccountId(
          'sales_food_delivery',
          order.branch_id,
          sp,
        );
        const debit =
          order.collection_mode === 'restaurant_collects'
            ? await this.accountMappings.resolveAccountId(
                'cash_drawer',
                order.branch_id,
                sp,
              )
            : accounts.receivable_account_id;
        const total = d(order.items_total);
        const tax = d(order.tax_total);
        const lines = [
          {
            account_id: debit,
            branch_id: order.branch_id,
            debit: m4(total),
            description: 'Platform order',
          },
          {
            account_id: sales,
            branch_id: order.branch_id,
            credit: m4(total.minus(tax)),
            description: 'Platform sales',
          },
        ];

        if (tax.gt(0)) {
          lines.push({
            account_id: await this.accountMappings.resolveAccountId(
              'vat_payable',
              order.branch_id,
              sp,
            ),
            branch_id: order.branch_id,
            credit: m4(tax),
            description: 'Sales tax',
          });
        }

        const entry = await this.posting.postEntry(
          sp,
          {
            entry_date: order.business_date,
            entry_type: 'sale',
            description: `Platform order ${order.external_order_id}`,
            source_module: 'dlv_platform_order',
            source_event_id: order.id,
            amounts_in: 'branch_currency',
            lines,
          },
          userId,
        );

        await sp('dlv_platform_orders')
          .withSchema(S)
          .where({ id: order.id })
          .update({ revenue_je_id: entry.id, revenue_post_error: null });
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'posting failed';

      await trx('dlv_platform_orders')
        .withSchema(S)
        .where({ id: order.id })
        .update({ revenue_post_error: message.slice(0, 300) });
    }
  }

  async retryRevenue(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    await this.db.transaction(async (trx) => {
      const order = await this.lockPlatform(trx, id);

      assertBranchInScope(scope, order.branch_id);

      if (order.status !== 'delivered')
        fail('DLV_PO_NOT_DELIVERED', 'Only a delivered order has revenue.');

      await this.postRevenue(trx, order, user.claims.sub);
    });

    return this.get(id, scope);
  }

  /* FR-DLV-027: the tax role in force on the order date decides the invoice */
  private async requestTaxInvoice(
    trx: Trx,
    order: PlatformOrderRow,
  ): Promise<void> {
    const role = await first<{ role: string }>(
      trx
        .from(`${S}.dlv_provider_tax_roles`)
        .select('role')
        .where({ provider_id: order.provider_id })
        .where('effective_from', '<=', order.business_date)
        .orderBy('effective_from', 'desc'),
    );
    const kind = role?.role ?? 'none';
    const items = d(order.items_total);
    const net = items.minus(order.commission_amount).minus(order.promo_share);
    const basisAmount = kind === 'reseller' ? net : items;
    const tax = items.isZero()
      ? d(0)
      : d(order.tax_total).mul(basisAmount).div(items);
    const [row] = await trx('dlv_tax_invoices')
      .withSchema(S)
      .insert({
        platform_order_id: order.id,
        provider_id: order.provider_id,
        branch_id: order.branch_id,
        role: kind,
        recipient: kind === 'reseller' ? 'platform' : 'consumer',
        basis: kind === 'reseller' ? 'net' : 'gross',
        amount: m4(basisAmount),
        tax_amount: m4(tax),
        status: kind === 'none' ? 'not_required' : 'pending',
      })
      .onConflict('platform_order_id')
      .ignore()
      .returning<{ id: string }[]>('id');

    if (!row || kind === 'none') return;

    try {
      const result = await this.taxPort.submit({
        id: row.id,
        platform_order_id: order.id,
        branch_id: order.branch_id,
        role: kind,
        recipient: kind === 'reseller' ? 'platform' : 'consumer',
        basis: kind === 'reseller' ? 'net' : 'gross',
        amount: m4(basisAmount),
        tax_amount: m4(tax),
      });

      await trx('dlv_tax_invoices').withSchema(S).where({ id: row.id }).update({
        status: result.status,
        document_ref: result.document_ref,
        attempts: 1,
        updated_at: new Date(),
      });
    } catch (error) {
      // BR-DLV-28: a tax-reporting failure never stops the order
      await trx('dlv_tax_invoices')
        .withSchema(S)
        .where({ id: row.id })
        .update({
          status: 'submission_failed',
          attempts: 1,
          last_error: (error instanceof Error ? error.message : 'failed').slice(
            0,
            500,
          ),
          updated_at: new Date(),
        });
    }
  }
}
