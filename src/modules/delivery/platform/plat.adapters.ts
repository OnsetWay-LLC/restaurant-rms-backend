import { createHmac, timingSafeEqual } from 'node:crypto';

import type {
  NormalizedLine,
  NormalizedOrder,
} from '../ops/dlv-platform-orders.service';
import { fail } from '../ops/ops.common';

import type {
  ActionSpec,
  ActionSpecs,
  AdapterCode,
  NormalizedRating,
  OutAction,
  PathMap,
  VerifyMode,
} from './plat.types';

/*
 * N5_DLV_PLAT — pure functions (no I/O): payload normalisation driven by a
 * path map, signature verification and rendering of outbound requests.
 *
 * IMPORTANT: the default path maps and endpoints of Talabat and Careem below
 * are best-effort defaults. They were NOT verified against a live sandbox
 * (no network, no partner credentials). Every one of them is overridable per
 * provider (path_map / endpoints) and the "preview-normalize" endpoint lets
 * the owner paste a real sample payload and see how it is read.
 */

export interface NormalizedEvent {
  type: string;
  order: NormalizedOrder | null;
  external_order_id: string | null;
  reason: string | null;
  party: string | null;
  status: string | null;
  rating: NormalizedRating | null;
}

/* ------------------------------ defaults ----------------------------- */

const GENERIC_MAP: PathMap = {
  event_type: 'event_type',
  event_map: {},
  order_root: 'order',
  id: 'id',
  store_id: 'store_id',
  placed_at: 'placed_at',
  order_type: 'type',
  pickup_values: ['pickup'],
  collection: 'collection',
  restaurant_collects_values: ['restaurant'],
  provider_collects_values: ['provider'],
  customer_name: ['customer.name'],
  customer_phone: 'customer.phone',
  address: ['address'],
  items: 'items',
  item_code: 'code',
  item_name: 'name',
  item_qty: 'quantity',
  item_price: 'unit_price',
  tax: 'totals.tax',
  delivery_fee: 'totals.delivery_fee',
  discount: 'totals.discount',
  promo_code: 'promo_code',
  reason: 'reason',
  party: 'party',
  status: 'status',
  status_map: {},
  rating_order: 'rating.order',
  rating_comment: 'rating.comment',
  rating_items: 'rating.items',
  rating_item_code: 'code',
  rating_item_name: 'name',
  rating_item_stars: 'stars',
  rating_item_comment: 'comment',
};

const TALABAT_MAP: PathMap = {
  event_type: 'eventType',
  event_map: {
    ORDER_CREATED: 'order.created',
    ORDER_CANCELLED: 'order.cancelled',
    ORDER_RETURNED: 'order.returned',
    ORDER_STATUS: 'order.status',
    ORDER_RATED: 'order.rated',
  },
  order_root: '',
  id: 'code',
  store_id: 'localInfo.platformRestaurantId',
  placed_at: 'createdAt',
  order_type: 'expeditionType',
  pickup_values: ['pickup'],
  collection: 'payment.type',
  restaurant_collects_values: ['cash', 'cod', 'cash_on_delivery'],
  provider_collects_values: ['online', 'card', 'prepaid'],
  customer_name: ['customer.firstName', 'customer.lastName'],
  customer_phone: 'customer.mobilePhone',
  address: [
    'delivery.address.street',
    'delivery.address.building',
    'delivery.address.city',
  ],
  items: 'products',
  item_code: 'remoteCode',
  item_name: 'name',
  item_qty: 'quantity',
  item_price: 'unitPrice',
  tax: 'price.vatTotal',
  delivery_fee: 'price.deliveryFee',
  discount: 'price.discountAmountTotal',
  promo_code: 'discounts.0.name',
  reason: 'reason',
  party: 'cancelledBy',
  status: 'status',
  status_map: {
    order_prepared: 'ready',
    order_picked_up: 'picked_up',
    order_delivered: 'delivered',
  },
  rating_order: 'rating.overall',
  rating_comment: 'rating.comment',
  rating_items: 'rating.items',
  rating_item_code: 'remoteCode',
  rating_item_name: 'name',
  rating_item_stars: 'rating',
  rating_item_comment: 'comment',
};

const CAREEM_MAP: PathMap = {
  event_type: 'event',
  event_map: {
    ORDER_PLACED: 'order.created',
    ORDER_CANCELLED: 'order.cancelled',
    ORDER_RETURNED: 'order.returned',
    ORDER_STATUS_UPDATED: 'order.status',
    ORDER_RATED: 'order.rated',
  },
  order_root: 'order',
  id: 'orderId',
  store_id: 'restaurantId',
  placed_at: 'createdAt',
  order_type: 'orderType',
  pickup_values: ['pickup', 'takeaway'],
  collection: 'paymentType',
  restaurant_collects_values: ['cash'],
  provider_collects_values: ['card', 'online', 'wallet'],
  customer_name: ['customer.name'],
  customer_phone: 'customer.phoneNumber',
  address: ['deliveryAddress.fullAddress'],
  items: 'items',
  item_code: 'externalId',
  item_name: 'name',
  item_qty: 'quantity',
  item_price: 'price',
  tax: 'tax',
  delivery_fee: 'deliveryFee',
  discount: 'discount',
  promo_code: 'promoCode',
  reason: 'reason',
  party: 'cancelledBy',
  status: 'status',
  status_map: {
    READY: 'ready',
    PICKED_UP: 'picked_up',
    DELIVERED: 'delivered',
  },
  rating_order: 'rating.stars',
  rating_comment: 'rating.comment',
  rating_items: 'rating.items',
  rating_item_code: 'externalId',
  rating_item_name: 'name',
  rating_item_stars: 'stars',
  rating_item_comment: 'comment',
};

export function defaultPathMap(adapter: AdapterCode): PathMap {
  if (adapter === 'talabat') return TALABAT_MAP;
  if (adapter === 'careem') return CAREEM_MAP;

  return GENERIC_MAP;
}

export function defaultVerify(adapter: AdapterCode): {
  mode: VerifyMode;
  header: string;
} {
  if (adapter === 'talabat')
    return { mode: 'bearer_token', header: 'authorization' };
  if (adapter === 'careem') {
    return { mode: 'hmac_sha256_hex', header: 'x-careem-signature' };
  }

  return { mode: 'hmac_sha256_hex', header: 'x-signature' };
}

const ITEM_FIELDS_GENERIC = {
  code: 'code',
  available: 'available',
  price: 'price',
  name: 'name',
};

const GENERIC_ACTIONS: ActionSpecs = {
  accept: {
    method: 'POST',
    path: '/orders/{order_id}/status',
    body: { status: 'accepted', prep_minutes: '{prep}' },
  },
  reject: {
    method: 'POST',
    path: '/orders/{order_id}/status',
    body: { status: 'rejected', reason: '{reason}' },
  },
  ready: {
    method: 'POST',
    path: '/orders/{order_id}/status',
    body: { status: 'ready' },
  },
  dispatched: {
    method: 'POST',
    path: '/orders/{order_id}/status',
    body: { status: 'picked_up' },
  },
  cancel: {
    method: 'POST',
    path: '/orders/{order_id}/status',
    body: { status: 'cancelled', reason: '{reason}' },
  },
  menu_availability: {
    method: 'POST',
    path: '/stores/{store_id}/availability',
    body: { items: '{items}' },
    item_fields: ITEM_FIELDS_GENERIC,
  },
  menu_push: {
    method: 'PUT',
    path: '/stores/{store_id}/menu',
    body: { items: '{items}' },
    item_fields: ITEM_FIELDS_GENERIC,
  },
};

const TALABAT_ACTIONS: ActionSpecs = {
  accept: {
    method: 'POST',
    path: '/order/status/{store_id}/{order_id}',
    body: { status: 'order_accepted', acceptanceTime: '{now}', message: '' },
  },
  reject: {
    method: 'POST',
    path: '/order/status/{store_id}/{order_id}',
    body: { status: 'order_rejected', message: '{reason}' },
  },
  ready: {
    method: 'POST',
    path: '/order/status/{store_id}/{order_id}',
    body: { status: 'order_prepared' },
  },
  dispatched: {
    method: 'POST',
    path: '/order/status/{store_id}/{order_id}',
    body: { status: 'order_picked_up' },
  },
  cancel: {
    method: 'POST',
    path: '/order/status/{store_id}/{order_id}',
    body: { status: 'order_cancelled', message: '{reason}' },
  },
  menu_availability: {
    method: 'POST',
    path: '/menu/availability/{store_id}',
    body: { items: '{items}' },
    item_fields: { code: 'remoteCode', available: 'available' },
  },
  menu_push: {
    method: 'PUT',
    path: '/menu/{store_id}',
    body: { items: '{items}' },
    item_fields: {
      code: 'remoteCode',
      available: 'available',
      price: 'price',
      name: 'name',
    },
  },
};

const CAREEM_ACTIONS: ActionSpecs = {
  accept: {
    method: 'PUT',
    path: '/orders/{order_id}/status',
    body: { status: 'ACCEPTED', preparationTime: '{prep}' },
  },
  reject: {
    method: 'PUT',
    path: '/orders/{order_id}/status',
    body: { status: 'REJECTED', reason: '{reason}' },
  },
  ready: {
    method: 'PUT',
    path: '/orders/{order_id}/status',
    body: { status: 'READY' },
  },
  dispatched: {
    method: 'PUT',
    path: '/orders/{order_id}/status',
    body: { status: 'PICKED_UP' },
  },
  cancel: {
    method: 'PUT',
    path: '/orders/{order_id}/status',
    body: { status: 'CANCELLED', reason: '{reason}' },
  },
  menu_availability: {
    method: 'POST',
    path: '/stores/{store_id}/menu/availability',
    body: { items: '{items}' },
    item_fields: { code: 'externalId', available: 'available' },
  },
  menu_push: {
    method: 'PUT',
    path: '/stores/{store_id}/menu',
    body: { items: '{items}' },
    item_fields: {
      code: 'externalId',
      available: 'available',
      price: 'price',
      name: 'name',
    },
  },
};

export function defaultActions(adapter: AdapterCode): ActionSpecs {
  if (adapter === 'talabat') return TALABAT_ACTIONS;
  if (adapter === 'careem') return CAREEM_ACTIONS;

  return GENERIC_ACTIONS;
}

export function mergeMap(base: PathMap, override: PathMap): PathMap {
  return {
    ...base,
    ...override,
    event_map: { ...(base.event_map ?? {}), ...(override.event_map ?? {}) },
    status_map: { ...(base.status_map ?? {}), ...(override.status_map ?? {}) },
  };
}

export function effectiveActions(
  adapter: AdapterCode,
  override: ActionSpecs,
): ActionSpecs {
  return { ...defaultActions(adapter), ...override };
}

/* ------------------------------ reading ----------------------------- */

export function getPath(source: unknown, path: string | undefined): unknown {
  if (path === undefined || path === '') return source;

  let current: unknown = source;

  for (const part of path.split('.')) {
    if (current === null || current === undefined) return undefined;

    if (Array.isArray(current)) {
      const index = Number(part);

      current = Number.isInteger(index)
        ? (current as unknown[])[index]
        : undefined;
    } else if (typeof current === 'object') {
      current = (current as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }

  return current;
}

function text(value: unknown): string | null {
  if (typeof value === 'string')
    return value.trim() === '' ? null : value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);

  return null;
}

function joined(
  source: unknown,
  paths: string[] | undefined,
  glue: string,
): string | null {
  const parts = (paths ?? [])
    .map((p) => text(getPath(source, p)))
    .filter((p): p is string => p !== null);

  return parts.length === 0 ? null : parts.join(glue);
}

function amount(value: unknown, field: string): number {
  if (value === undefined || value === null || value === '') return 0;

  const n =
    typeof value === 'number'
      ? value
      : Number((typeof value === 'string' ? value : '').replace(/,/g, ''));

  if (!Number.isFinite(n) || n < 0) {
    return fail(
      'DLV_WEBHOOK_PAYLOAD_INVALID',
      `${field} is not a valid number.`,
    );
  }

  return n;
}

function stars(value: unknown, field: string): number {
  const n = typeof value === 'number' ? value : Number(value);

  if (!Number.isFinite(n) || n < 1 || n > 5) {
    return fail(
      'DLV_WEBHOOK_PAYLOAD_INVALID',
      `${field} must be between 1 and 5.`,
    );
  }

  return Math.round(n);
}

function lower(values: string[] | undefined): string[] {
  return (values ?? []).map((v) => v.toLowerCase());
}

/* ------------------------------ normalise ----------------------------- */

export function normalizeEvent(
  payload: Record<string, unknown>,
  map: PathMap,
): NormalizedEvent {
  const root = getPath(payload, map.order_root);
  const rootObj: unknown = root ?? payload;
  const rawType = map.event_type
    ? text(getPath(payload, map.event_type))
    : null;
  let type: string;

  if (rawType) {
    type = map.event_map?.[rawType] ?? rawType;
  } else {
    type = Array.isArray(getPath(rootObj, map.items))
      ? 'order.created'
      : 'unknown';
  }

  const id = text(getPath(rootObj, map.id)) ?? text(getPath(payload, map.id));
  const reason =
    text(getPath(payload, map.reason)) ?? text(getPath(rootObj, map.reason));
  const party =
    text(getPath(payload, map.party)) ?? text(getPath(rootObj, map.party));
  const base: NormalizedEvent = {
    type,
    order: null,
    external_order_id: id,
    reason,
    party,
    status: null,
    rating: null,
  };

  if (type === 'order.status') {
    const raw =
      text(getPath(payload, map.status)) ?? text(getPath(rootObj, map.status));

    return {
      ...base,
      status: raw ? (map.status_map?.[raw] ?? raw.toLowerCase()) : null,
    };
  }

  if (type === 'order.rated') {
    const itemsRaw =
      getPath(payload, map.rating_items) ?? getPath(rootObj, map.rating_items);
    const list = Array.isArray(itemsRaw) ? (itemsRaw as unknown[]) : [];
    const overall =
      getPath(payload, map.rating_order) ?? getPath(rootObj, map.rating_order);

    return {
      ...base,
      rating: {
        order_stars:
          overall === undefined || overall === null
            ? null
            : stars(overall, 'rating'),
        comment:
          text(getPath(payload, map.rating_comment)) ??
          text(getPath(rootObj, map.rating_comment)),
        rated_at: new Date(),
        items: list.flatMap((it) => {
          const code = text(getPath(it, map.rating_item_code));
          const value = getPath(it, map.rating_item_stars);

          if (!code || value === undefined || value === null) return [];

          return [
            {
              code,
              name: text(getPath(it, map.rating_item_name)),
              stars: stars(value, 'item rating'),
              comment: text(getPath(it, map.rating_item_comment)),
            },
          ];
        }),
      },
    };
  }

  if (type !== 'order.created') return base;

  if (!id)
    return fail(
      'DLV_WEBHOOK_PAYLOAD_INVALID',
      'The order id was not found in the payload.',
    );

  const itemsRaw = getPath(rootObj, map.items);
  const items = Array.isArray(itemsRaw) ? (itemsRaw as unknown[]) : [];

  if (items.length === 0)
    return fail('DLV_WEBHOOK_PAYLOAD_INVALID', 'The order has no items.');

  const placedText = text(getPath(rootObj, map.placed_at));
  const placed = new Date(placedText ?? Date.now());
  const orderType = (
    text(getPath(rootObj, map.order_type)) ?? ''
  ).toLowerCase();
  const collection = (
    text(getPath(rootObj, map.collection)) ?? ''
  ).toLowerCase();
  const lines: NormalizedLine[] = items.map((it) => {
    const price = getPath(it, map.item_price);

    return {
      code: text(getPath(it, map.item_code)) ?? '',
      name:
        text(getPath(it, map.item_name)) ??
        text(getPath(it, map.item_code)) ??
        '',
      quantity: amount(getPath(it, map.item_qty), 'quantity'),
      unit_price:
        price === undefined || price === null || price === ''
          ? null
          : amount(price, 'unit_price'),
    };
  });

  if (lines.some((l) => l.code === '' || l.quantity <= 0)) {
    return fail(
      'DLV_WEBHOOK_PAYLOAD_INVALID',
      'Every item needs a code and a quantity above zero.',
    );
  }

  const order: NormalizedOrder = {
    external_order_id: id,
    external_store_id:
      text(getPath(rootObj, map.store_id)) ??
      text(getPath(payload, map.store_id)),
    placed_at: Number.isNaN(placed.getTime()) ? new Date() : placed,
    order_type: lower(map.pickup_values).includes(orderType)
      ? 'pickup'
      : 'delivery',
    collection_mode: lower(map.restaurant_collects_values).includes(collection)
      ? 'restaurant_collects'
      : lower(map.provider_collects_values).includes(collection)
        ? 'provider_collects'
        : null,
    customer_name: joined(rootObj, map.customer_name, ' '),
    customer_phone: text(getPath(rootObj, map.customer_phone)),
    address_text: joined(rootObj, map.address, ', '),
    lines,
    tax_total: amount(getPath(rootObj, map.tax), 'tax'),
    delivery_fee: amount(getPath(rootObj, map.delivery_fee), 'delivery_fee'),
    discount_total: amount(getPath(rootObj, map.discount), 'discount'),
    promo_campaign_code: text(getPath(rootObj, map.promo_code)),
  };

  return { ...base, order };
}

/* ------------------------------ verify ----------------------------- */

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);

  return x.length === y.length && timingSafeEqual(x, y);
}

export function verifySignature(
  mode: VerifyMode,
  secret: string,
  rawText: string,
  headerValue: string | undefined,
): boolean {
  const given = (headerValue ?? '').trim();

  if (given === '') return false;

  if (mode === 'hmac_sha256_hex') {
    const expected = createHmac('sha256', secret).update(rawText).digest('hex');

    return safeEqual(given.replace(/^sha256=/i, '').toLowerCase(), expected);
  }

  if (mode === 'hmac_sha256_base64') {
    const expected = createHmac('sha256', secret)
      .update(rawText)
      .digest('base64');

    return safeEqual(given.replace(/^sha256=/i, ''), expected);
  }

  if (mode === 'bearer_token') {
    return safeEqual(given.replace(/^bearer\s+/i, ''), secret);
  }

  return safeEqual(given, secret);
}

/* ------------------------------ outbound ----------------------------- */

export interface RenderContext {
  order_id: string;
  store_id: string;
  reason: string;
  prep: number;
  now: string;
}

export interface MenuItemPayload {
  code: string;
  available: boolean;
  price?: string | null;
  name?: string | null;
}

function substitute(
  value: unknown,
  ctx: Record<string, string | number>,
  items: unknown[],
): unknown {
  if (typeof value === 'string') {
    if (value === '{items}') return items;

    const whole = /^\{(\w+)\}$/.exec(value);

    if (whole && whole[1] in ctx) return ctx[whole[1]];

    return value.replace(/\{(\w+)\}/g, (_m, key: string) =>
      String(ctx[key] ?? ''),
    );
  }

  if (Array.isArray(value))
    return (value as unknown[]).map((v) => substitute(v, ctx, items));

  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        substitute(v, ctx, items),
      ]),
    );
  }

  return value;
}

export function renderAction(
  spec: ActionSpec,
  ctx: RenderContext,
  items: MenuItemPayload[],
): {
  method: 'POST' | 'PUT' | 'PATCH';
  path: string;
  body: Record<string, unknown>;
} {
  const fields = spec.item_fields ?? { code: 'code', available: 'available' };
  const shaped = items.map((it) => {
    const row: Record<string, unknown> = {
      [fields.code]: it.code,
      [fields.available]: it.available,
    };

    if (fields.price && it.price !== undefined && it.price !== null)
      row[fields.price] = it.price;
    if (fields.name && it.name !== undefined && it.name !== null)
      row[fields.name] = it.name;

    return row;
  });
  const plain: Record<string, string | number> = { ...ctx };
  const encoded: Record<string, string | number> = {
    ...ctx,
    order_id: encodeURIComponent(ctx.order_id),
    store_id: encodeURIComponent(ctx.store_id),
  };

  return {
    method: spec.method,
    path: String(substitute(spec.path, encoded, [])),
    body: substitute(spec.body, plain, shaped) as Record<string, unknown>,
  };
}

export function actionOf(name: string): OutAction | null {
  const known: OutAction[] = [
    'accept',
    'reject',
    'ready',
    'dispatched',
    'cancel',
    'menu_availability',
    'menu_push',
  ];

  return known.find((k) => k === name) ?? null;
}
