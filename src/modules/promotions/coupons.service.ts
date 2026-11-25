import { randomInt } from 'node:crypto';

import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { DatabaseService } from '../../database/database.service';

import type {
  CreateBatchDto,
  CreateCouponDto,
  ListCouponsQueryDto,
  UpdateCouponDto,
} from './dto/runtime.dto';
import {
  APP,
  conflict,
  notFound,
  pageOf,
  unprocessable,
} from './promotions.common';
import type { Db } from './promotions.common';

/* no 0/O/1/I/L: a code is read out over the counter */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CHUNK = 5000;

export interface CouponRow {
  id: string;
  code: string;
  promotion_code: string;
  coupon_kind: 'single_use' | 'multi_use' | 'customer_specific';
  status: 'active' | 'disabled' | 'exhausted' | 'expired';
  max_redemptions: number | null;
  max_per_customer: number | null;
  redemption_count: number;
  customer_id: string | null;
  valid_from: Date | null;
  valid_to: Date | null;
  batch_id: string | null;
  reserved_order_id: string | null;
  reserved_until: Date | null;
  disabled_reason: string | null;
  created_at: Date;
}

export interface RedemptionRow {
  id: string;
  coupon_id: string;
  order_id: string;
  customer_id: string | null;
  client_generated_id: string;
  status: string;
  redeemed_at: Date;
}

export interface CouponInspectContext {
  customerId: string | null;
  orderId: string | null;
  now: Date;
}

/* each refusal carries one clear reason, in Arabic too (FR-PRM-012) */
const MESSAGES: Record<string, { en: string; ar: string }> = {
  COUPON_NOT_FOUND: {
    en: 'The coupon code does not exist.',
    ar: 'كود القسيمة غير موجود.',
  },
  COUPON_DISABLED: {
    en: 'This coupon is disabled.',
    ar: 'هذه القسيمة معطّلة.',
  },
  COUPON_EXPIRED: {
    en: 'This coupon has expired.',
    ar: 'انتهت صلاحية هذه القسيمة.',
  },
  COUPON_NOT_YET_VALID: {
    en: 'This coupon is not valid yet.',
    ar: 'هذه القسيمة غير سارية بعد.',
  },
  COUPON_ALREADY_REDEEMED: {
    en: 'This coupon was already used.',
    ar: 'تم استخدام هذا الكود مسبقًا.',
  },
  COUPON_EXHAUSTED: {
    en: 'This coupon has no uses left.',
    ar: 'استُنفدت مرات استخدام هذه القسيمة.',
  },
  COUPON_CUSTOMER_MISMATCH: {
    en: 'This coupon belongs to another customer.',
    ar: 'هذه القسيمة مخصّصة لعميل آخر.',
  },
  COUPON_CUSTOMER_REQUIRED: {
    en: 'This coupon needs a customer on the order.',
    ar: 'هذه القسيمة تتطلب ربط عميل بالطلب.',
  },
  COUPON_CUSTOMER_LIMIT: {
    en: 'This customer used the coupon the most times allowed.',
    ar: 'بلغ العميل الحد الأقصى لاستخدام هذه القسيمة.',
  },
  COUPON_RESERVED: {
    en: 'This coupon is held by another order right now.',
    ar: 'هذه القسيمة محجوزة لطلب آخر حاليًا.',
  },
  COUPON_PROMOTION_INACTIVE: {
    en: 'The promotion behind this coupon is not running.',
    ar: 'العرض المرتبط بهذه القسيمة غير فعّال.',
  },
};

export class CouponRefusal extends Error {
  constructor(
    readonly code: string,
    readonly status: 404 | 409 | 422,
  ) {
    super(MESSAGES[code]?.en ?? code);
  }

  toException(extra?: Record<string, unknown>) {
    const body = {
      code: this.code,
      message: this.message,
      message_ar: MESSAGES[this.code]?.ar ?? this.message,
      ...(extra ?? {}),
    };

    if (this.status === 404) return new NotFoundException(body);
    if (this.status === 409) return new ConflictException(body);

    return new UnprocessableEntityException(body);
  }
}

@Injectable()
export class CouponsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ codes ----------------------------- */

  private randomCode(prefix: string, length: number): string {
    let out = '';

    for (let i = 0; i < length; i += 1)
      out += ALPHABET[randomInt(ALPHABET.length)];

    return `${prefix}${out}`;
  }

  private async requirePromotionCode(db: Db, code: string): Promise<void> {
    const found = await db('prm_promotions')
      .withSchema(APP)
      .where({ code })
      .whereNot({ status: 'archived' })
      .select<{ id: string }[]>('id')
      .first();

    if (!found) {
      throw unprocessable(
        'PRM_PROMOTION_NOT_FOUND',
        `There is no promotion with code ${code}.`,
      );
    }
  }

  /* ------------------------------ admin ----------------------------- */

  async create(dto: CreateCouponDto, user: AuthenticatedUserContext) {
    if (dto.coupon_kind === 'customer_specific' && !dto.customer_id) {
      throw unprocessable(
        'COUPON_CUSTOMER_REQUIRED',
        'A customer-specific coupon needs a customer_id.',
      );
    }

    if (
      dto.valid_from &&
      dto.valid_to &&
      new Date(dto.valid_to) <= new Date(dto.valid_from)
    ) {
      throw unprocessable(
        'PRM_INVALID_PERIOD',
        'valid_to must be after valid_from.',
      );
    }

    return this.db().transaction(async (trx) => {
      await this.requirePromotionCode(trx, dto.promotion_code);

      const code = dto.code ?? this.randomCode('', 10);
      const exists = await trx('prm_coupons')
        .withSchema(APP)
        .whereRaw('upper(code) = ?', [code])
        .select<{ id: string }[]>('id')
        .first();

      if (exists)
        throw conflict(
          'COUPON_CODE_DUPLICATE',
          `The code ${code} already exists.`,
        );

      const [row] = await trx('prm_coupons')
        .withSchema(APP)
        .insert({
          code,
          promotion_code: dto.promotion_code,
          coupon_kind: dto.coupon_kind,
          max_redemptions:
            dto.coupon_kind === 'single_use'
              ? 1
              : (dto.max_redemptions ?? null),
          max_per_customer: dto.max_per_customer ?? null,
          customer_id: dto.customer_id ?? null,
          valid_from: dto.valid_from ?? null,
          valid_to: dto.valid_to ?? null,
          created_by: user.claims.sub,
        })
        .returning<CouponRow[]>('*');

      return row;
    });
  }

  async list(query: ListCouponsQueryDto) {
    const { page, limit, offset } = pageOf(query.page, query.limit, 50);
    const base = this.db()('prm_coupons').withSchema(APP);

    if (query.promotion_code)
      base.where({ promotion_code: query.promotion_code.toUpperCase() });
    if (query.status) base.where({ status: query.status });
    if (query.batch_id) base.where({ batch_id: query.batch_id });
    if (query.q)
      base.whereRaw('upper(code) LIKE ?', [`%${query.q.toUpperCase()}%`]);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('id as count');
    const data = await base
      .clone()
      .select<CouponRow[]>('*')
      .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'id' }])
      .limit(limit)
      .offset(offset);

    return {
      data,
      page,
      limit,
      total: Number(count),
      has_next: offset + data.length < Number(count),
    };
  }

  async get(id: string) {
    const coupon = await this.db()('prm_coupons')
      .withSchema(APP)
      .where({ id })
      .select<CouponRow[]>('*')
      .first();

    if (!coupon) throw notFound('COUPON_NOT_FOUND', 'Coupon was not found.');

    const redemptions = await this.db()('prm_coupon_redemptions')
      .withSchema(APP)
      .where({ coupon_id: id })
      .orderBy('redeemed_at', 'desc')
      .limit(200)
      .select<RedemptionRow[]>('*');

    return { ...coupon, redemptions };
  }

  async update(id: string, dto: UpdateCouponDto) {
    return this.db().transaction(async (trx) => {
      const coupon = await trx('prm_coupons')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .select<CouponRow[]>('*')
        .first();

      if (!coupon) throw notFound('COUPON_NOT_FOUND', 'Coupon was not found.');

      const patch: Record<string, unknown> = { updated_at: trx.fn.now() };

      if (dto.status === 'disabled') {
        patch.status = 'disabled';
        patch.disabled_reason = dto.disabled_reason ?? null;
      }

      if (dto.status === 'active') {
        const maxed =
          coupon.max_redemptions !== null &&
          coupon.redemption_count >= coupon.max_redemptions;

        patch.status = maxed ? 'exhausted' : 'active';
        patch.disabled_reason = null;
      }

      if (dto.valid_to !== undefined) patch.valid_to = dto.valid_to;

      if (dto.max_redemptions !== undefined) {
        if (dto.max_redemptions < coupon.redemption_count) {
          throw unprocessable(
            'COUPON_MAX_TOO_LOW',
            'max_redemptions cannot be below the uses already made.',
          );
        }

        patch.max_redemptions = dto.max_redemptions;

        if (
          coupon.status === 'exhausted' &&
          dto.max_redemptions > coupon.redemption_count
        ) {
          patch.status = 'active';
        }
      }

      await trx('prm_coupons').withSchema(APP).where({ id }).update(patch);

      return trx('prm_coupons')
        .withSchema(APP)
        .where({ id })
        .select<CouponRow[]>('*')
        .first();
    });
  }

  /* --------------------------- batch generation --------------------- */

  async createBatch(dto: CreateBatchDto, user: AuthenticatedUserContext) {
    if (
      dto.valid_from &&
      dto.valid_to &&
      new Date(dto.valid_to) <= new Date(dto.valid_from)
    ) {
      throw unprocessable(
        'PRM_INVALID_PERIOD',
        'valid_to must be after valid_from.',
      );
    }

    const kind = dto.coupon_kind ?? 'single_use';
    const length = dto.code_length ?? 8;
    const prefix = dto.prefix ?? '';
    const maxRedemptions =
      kind === 'single_use' ? 1 : (dto.max_redemptions ?? null);

    return this.db().transaction(async (trx) => {
      await this.requirePromotionCode(trx, dto.promotion_code);

      const [batch] = await trx('prm_coupon_batches')
        .withSchema(APP)
        .insert({
          name: dto.name,
          promotion_code: dto.promotion_code,
          coupon_kind: kind,
          quantity: dto.count,
          prefix,
          code_length: length,
          max_redemptions: maxRedemptions,
          max_per_customer: dto.max_per_customer ?? null,
          valid_from: dto.valid_from ?? null,
          valid_to: dto.valid_to ?? null,
          created_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');
      let made = 0;
      let attempts = 0;

      while (made < dto.count) {
        attempts += 1;

        if (attempts > 40) {
          throw unprocessable(
            'COUPON_BATCH_COLLISION',
            'Could not find enough free codes; use a longer code_length or another prefix.',
          );
        }

        const want = Math.min(CHUNK, dto.count - made);
        const codes = new Set<string>();

        while (codes.size < want) codes.add(this.randomCode(prefix, length));

        const result: { rows: unknown[] } = await trx.raw(
          `INSERT INTO ${APP}.prm_coupons
             (code, promotion_code, coupon_kind, max_redemptions, max_per_customer,
              valid_from, valid_to, batch_id, created_by)
           SELECT t.c, ?, ?, ?, ?, ?, ?, ?, ?
           FROM jsonb_array_elements_text(?::jsonb) AS t(c)
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [
            dto.promotion_code,
            kind,
            maxRedemptions,
            dto.max_per_customer ?? null,
            dto.valid_from ?? null,
            dto.valid_to ?? null,
            batch.id,
            user.claims.sub,
            JSON.stringify([...codes]),
          ],
        );

        made += result.rows.length;
      }

      return { batch_id: batch.id, status: 'completed', count: made };
    });
  }

  async listBatches() {
    const items = await this.db()('prm_coupon_batches as b')
      .withSchema(APP)
      .leftJoin('prm_coupons as c', 'c.batch_id', 'b.id')
      .groupBy('b.id')
      .orderBy('b.created_at', 'desc')
      .select<
        {
          id: string;
          name: string;
          promotion_code: string;
          quantity: number;
          created_at: Date;
          redeemed: string;
        }[]
      >(
        'b.id',
        'b.name',
        'b.promotion_code',
        'b.quantity',
        'b.created_at',
        this.db().raw('coalesce(sum(c.redemption_count), 0)::text AS redeemed'),
      );

    return { items };
  }

  async exportBatchCsv(batchId: string): Promise<string> {
    const batch = await this.db()('prm_coupon_batches')
      .withSchema(APP)
      .where({ id: batchId })
      .select<{ id: string }[]>('id')
      .first();

    if (!batch)
      throw notFound('COUPON_BATCH_NOT_FOUND', 'Batch was not found.');

    const rows = await this.db()('prm_coupons')
      .withSchema(APP)
      .where({ batch_id: batchId })
      .orderBy('code')
      .select<
        Pick<CouponRow, 'code' | 'status' | 'valid_to' | 'promotion_code'>[]
      >('code', 'status', 'valid_to', 'promotion_code');

    return [
      'code,promotion_code,status,valid_to',
      ...rows.map(
        (r) =>
          `${r.code},${r.promotion_code},${r.status},${r.valid_to ? r.valid_to.toISOString() : ''}`,
      ),
    ].join('\n');
  }

  /* ------------------------ validation (shared) ---------------------- */

  async findByCode(
    db: Db,
    code: string,
    forUpdate = false,
  ): Promise<CouponRow | null> {
    const q = db('prm_coupons')
      .withSchema(APP)
      .whereRaw('upper(code) = ?', [code.trim().toUpperCase()]);

    if (forUpdate) q.forUpdate();

    const row = await q.select<CouponRow[]>('*').first();

    return row ?? null;
  }

  /* throws a CouponRefusal; the caller turns it into an exception or a result */
  async inspect(
    db: Db,
    coupon: CouponRow | null,
    ctx: CouponInspectContext,
  ): Promise<CouponRow> {
    if (!coupon) throw new CouponRefusal('COUPON_NOT_FOUND', 404);

    if (coupon.status === 'disabled')
      throw new CouponRefusal('COUPON_DISABLED', 422);

    if (
      coupon.status === 'expired' ||
      (coupon.valid_to && coupon.valid_to <= ctx.now)
    ) {
      throw new CouponRefusal('COUPON_EXPIRED', 422);
    }

    if (coupon.valid_from && coupon.valid_from > ctx.now) {
      throw new CouponRefusal('COUPON_NOT_YET_VALID', 422);
    }

    if (
      coupon.status === 'exhausted' ||
      (coupon.max_redemptions !== null &&
        coupon.redemption_count >= coupon.max_redemptions)
    ) {
      throw new CouponRefusal(
        coupon.max_redemptions === 1
          ? 'COUPON_ALREADY_REDEEMED'
          : 'COUPON_EXHAUSTED',
        409,
      );
    }

    if (coupon.customer_id) {
      if (!ctx.customerId)
        throw new CouponRefusal('COUPON_CUSTOMER_REQUIRED', 422);

      if (coupon.customer_id !== ctx.customerId) {
        throw new CouponRefusal('COUPON_CUSTOMER_MISMATCH', 422);
      }
    }

    if (coupon.max_per_customer !== null) {
      if (!ctx.customerId)
        throw new CouponRefusal('COUPON_CUSTOMER_REQUIRED', 422);

      const used = await db('prm_coupon_redemptions')
        .withSchema(APP)
        .where({
          coupon_id: coupon.id,
          customer_id: ctx.customerId,
          status: 'redeemed',
        })
        .count<{ count: string }[]>('id as count')
        .first();

      if (Number(used?.count ?? 0) >= coupon.max_per_customer) {
        throw new CouponRefusal('COUPON_CUSTOMER_LIMIT', 422);
      }
    }

    if (
      coupon.max_redemptions === 1 &&
      coupon.reserved_until &&
      coupon.reserved_until > ctx.now &&
      coupon.reserved_order_id !== ctx.orderId
    ) {
      throw new CouponRefusal('COUPON_RESERVED', 409);
    }

    return coupon;
  }

  /* the live version of the promotion a coupon unlocks */
  async activePromotionId(
    db: Db,
    promotionCode: string,
  ): Promise<string | null> {
    const row = await db('prm_promotions')
      .withSchema(APP)
      .where({ code: promotionCode, status: 'active' })
      .select<{ id: string }[]>('id')
      .first();

    return row?.id ?? null;
  }

  /* hold a one-use code for an order while the cashier finishes (validate) */
  async reserve(
    db: Db,
    coupon: CouponRow,
    orderId: string | null,
    minutes: number,
  ): Promise<Date | null> {
    if (coupon.max_redemptions !== 1 || !orderId) return null;

    const until = new Date(Date.now() + minutes * 60_000);

    await db('prm_coupons')
      .withSchema(APP)
      .where({ id: coupon.id })
      .update({ reserved_order_id: orderId, reserved_until: until });

    return until;
  }

  /* ------------------------------ redeem ---------------------------- */

  /*
   * BR-PRM-12 — atomic, single-use safe: the coupon row is locked, checked
   * and counted in one transaction, and the redemption is unique per
   * (coupon, order) and per Idempotency-Key.
   */
  async redeem(
    trx: Knex.Transaction,
    input: {
      code: string;
      orderId: string;
      customerId: string | null;
      userId: string | null;
      idempotencyKey: string;
    },
  ): Promise<{
    redemption: RedemptionRow;
    coupon: CouponRow;
    repeated: boolean;
  }> {
    const byKey = await trx('prm_coupon_redemptions')
      .withSchema(APP)
      .where({ client_generated_id: input.idempotencyKey })
      .select<RedemptionRow[]>('*')
      .first();
    const coupon = await this.findByCode(trx, input.code, true);

    if (byKey) {
      if (
        !coupon ||
        byKey.coupon_id !== coupon.id ||
        byKey.order_id !== input.orderId
      ) {
        throw conflict(
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was used for a different redemption.',
        );
      }

      return { redemption: byKey, coupon, repeated: true };
    }

    if (coupon) {
      const same = await trx('prm_coupon_redemptions')
        .withSchema(APP)
        .where({
          coupon_id: coupon.id,
          order_id: input.orderId,
          status: 'redeemed',
        })
        .select<RedemptionRow[]>('*')
        .first();

      if (same) return { redemption: same, coupon, repeated: true };
    }

    try {
      await this.inspect(trx, coupon, {
        customerId: input.customerId,
        orderId: input.orderId,
        now: new Date(),
      });
    } catch (error) {
      if (error instanceof CouponRefusal) throw error.toException();

      throw error;
    }

    const locked = coupon as CouponRow;
    const nextCount = locked.redemption_count + 1;
    const exhausted =
      locked.max_redemptions !== null && nextCount >= locked.max_redemptions;

    await trx('prm_coupons')
      .withSchema(APP)
      .where({ id: locked.id })
      .update({
        redemption_count: nextCount,
        status: exhausted ? 'exhausted' : 'active',
        reserved_order_id: null,
        reserved_until: null,
        updated_at: trx.fn.now(),
      });

    const [redemption] = await trx('prm_coupon_redemptions')
      .withSchema(APP)
      .insert({
        coupon_id: locked.id,
        order_id: input.orderId,
        customer_id: input.customerId,
        client_generated_id: input.idempotencyKey,
        redeemed_by: input.userId,
      })
      .returning<RedemptionRow[]>('*');

    return {
      redemption,
      coupon: { ...locked, redemption_count: nextCount },
      repeated: false,
    };
  }

  /* BR-PRM-11 — nothing is deleted: the redemption is marked reversed */
  async reverseRedemptions(
    trx: Knex.Transaction,
    orderId: string,
    reason: string,
  ): Promise<number> {
    const rows = await trx('prm_coupon_redemptions')
      .withSchema(APP)
      .where({ order_id: orderId, status: 'redeemed' })
      .forUpdate()
      .select<RedemptionRow[]>('*');

    for (const row of rows) {
      await trx('prm_coupon_redemptions')
        .withSchema(APP)
        .where({ id: row.id })
        .update({
          status: 'reversed',
          reversed_at: trx.fn.now(),
          reverse_reason: reason,
        });
      await trx.raw(
        `UPDATE ${APP}.prm_coupons
           SET redemption_count = GREATEST(redemption_count - 1, 0),
               status = CASE
                 WHEN status = 'exhausted' AND (valid_to IS NULL OR valid_to > now()) THEN 'active'
                 ELSE status END,
               updated_at = now()
         WHERE id = ?`,
        [row.coupon_id],
      );
    }

    return rows.length;
  }

  /* ------------------------------- job ------------------------------ */

  async expireDue(): Promise<number> {
    const expired = await this.db()('prm_coupons')
      .withSchema(APP)
      .where({ status: 'active' })
      .whereNotNull('valid_to')
      .where('valid_to', '<', new Date())
      .update({ status: 'expired', updated_at: this.db().fn.now() });

    await this.db()('prm_coupons')
      .withSchema(APP)
      .whereNotNull('reserved_until')
      .where('reserved_until', '<', new Date())
      .update({ reserved_order_id: null, reserved_until: null });

    return expired;
  }
}
