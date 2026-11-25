import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { SalAuditService } from '../common/sal-audit.service';
import { conflict, notFound, unprocessable } from '../common/sal-errors';
import { dec, isRealDate, s4, todayYmd, ymd } from '../common/sal-money';
import { pageOf } from '../common/sal-paging';
import type { PageResult } from '../common/sal-paging';
import { SalPermsService } from '../common/sal-perms.service';
import { SalSettingsService } from '../common/sal-settings.service';
import { APP } from '../sales.constants';

import type {
  CreatePriceAgreementDto,
  ListPriceAgreementsQueryDto,
} from './price-agreements.dto';

export interface PriceAgreementRow {
  id: string;
  customer_id: string;
  item_id: string;
  agreed_price: string;
  base_price_at_creation: string;
  valid_from: string;
  valid_to: string | null;
  status: string;
  approved_by: string | null;
  approved_at: Date | null;
  cancelled_at: Date | null;
  created_at: Date;
  created_by: string | null;
}

export interface ResolvedPrice {
  unit_price: string;
  source: 'agreement' | 'item';
  agreement_id: string | null;
  base_price: string;
  /* the agreement ended and the base price is used instead */
  warning: 'PRICE_AGREEMENT_EXPIRED' | null;
}

export interface ItemLite {
  id: string;
  name: string;
  base_price: string;
  status: string;
  is_open_price: boolean;
}

/*
 * FR-SAL-012 — special prices of a corporate customer. They only fill the
 * unit price of a SAL document line; the POS price engine is untouched.
 * A price more than price_discount_approval_pct below the base price waits
 * for sal.price_agreement.approve. The period is inclusive on both ends.
 */
@Injectable()
export class PriceAgreementsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: SalSettingsService,
    private readonly perms: SalPermsService,
    private readonly audit: SalAuditService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async create(
    dto: CreatePriceAgreementDto,
    user: AuthenticatedUserContext,
  ): Promise<PriceAgreementRow> {
    if (
      !isRealDate(dto.valid_from) ||
      (dto.valid_to && !isRealDate(dto.valid_to))
    ) {
      throw unprocessable(
        'INVALID_DATE',
        'Dates must be real YYYY-MM-DD dates.',
      );
    }

    if (dto.valid_to && dto.valid_to < dto.valid_from) {
      throw unprocessable(
        'SAL_PRICE_PERIOD_INVALID',
        'valid_to cannot be before valid_from.',
      );
    }

    return this.db().transaction(async (trx) => {
      const customer = await trx('sal_customers')
        .withSchema(APP)
        .where({ id: dto.customer_id })
        .forUpdate()
        .select<{ id: string; status: string }[]>('id', 'status')
        .first();

      if (!customer) {
        throw notFound('SAL_CUSTOMER_NOT_FOUND', 'Customer was not found.');
      }

      if (customer.status !== 'active') {
        throw conflict(
          'SAL_CUSTOMER_INACTIVE',
          'Price agreements are made for active customers only.',
        );
      }

      const item = await this.requireItem(trx, dto.item_id);

      if (item.status !== 'active') {
        throw unprocessable(
          'SAL_ITEM_NOT_ACTIVE',
          'The item is not active in the menu.',
        );
      }

      await this.assertNoOverlap(
        trx,
        dto.customer_id,
        dto.item_id,
        dto.valid_from,
        dto.valid_to ?? null,
        null,
      );

      const settings = await this.settings.get(trx);
      const base = dec(item.base_price);
      const agreed = dec(dto.agreed_price);
      const discountPct = base.gt(0)
        ? base.minus(agreed).dividedBy(base).times(100)
        : new Decimal(0);
      const needsApproval = discountPct.gt(
        settings.price_discount_approval_pct,
      );
      const canApprove = this.perms.can(
        user,
        'sal.price_agreement.approve',
        null,
      );
      const active = !needsApproval || canApprove;
      const [row] = await trx('sal_price_agreements')
        .withSchema(APP)
        .insert({
          customer_id: dto.customer_id,
          item_id: dto.item_id,
          agreed_price: s4(agreed),
          base_price_at_creation: s4(base),
          valid_from: dto.valid_from,
          valid_to: dto.valid_to ?? null,
          status: active ? 'active' : 'pending_approval',
          approved_by: needsApproval && canApprove ? user.claims.sub : null,
          approved_at: needsApproval && canApprove ? trx.fn.now() : null,
          created_by: user.claims.sub,
        })
        .returning<PriceAgreementRow[]>('*');

      await this.audit.record(
        {
          customerId: dto.customer_id,
          entityType: 'sal_price_agreement',
          entityId: row.id,
          eventType: 'price_agreement_created',
          after: {
            item: item.name,
            agreed_price: row.agreed_price,
            base_price: row.base_price_at_creation,
            discount_pct: discountPct.toFixed(2),
            status: row.status,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return row;
    });
  }

  async approve(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<PriceAgreementRow> {
    return this.db().transaction(async (trx) => {
      const row = await this.lock(trx, id);

      if (row.status !== 'pending_approval') {
        throw conflict(
          'SAL_PRICE_AGREEMENT_STATUS_INVALID',
          'Only an agreement waiting for approval can be approved.',
          { status: row.status },
        );
      }

      await this.assertNoOverlap(
        trx,
        row.customer_id,
        row.item_id,
        ymd(row.valid_from),
        row.valid_to ? ymd(row.valid_to) : null,
        row.id,
      );

      const [updated] = await trx('sal_price_agreements')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'active',
          approved_by: user.claims.sub,
          approved_at: trx.fn.now(),
        })
        .returning<PriceAgreementRow[]>('*');

      await this.audit.record(
        {
          customerId: row.customer_id,
          entityType: 'sal_price_agreement',
          entityId: id,
          eventType: 'price_agreement_approved',
          after: { agreed_price: updated.agreed_price },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return updated;
    });
  }

  async cancel(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<PriceAgreementRow> {
    return this.db().transaction(async (trx) => {
      const row = await this.lock(trx, id);

      if (row.status === 'cancelled') return row;

      const [updated] = await trx('sal_price_agreements')
        .withSchema(APP)
        .where({ id })
        .update({ status: 'cancelled', cancelled_at: trx.fn.now() })
        .returning<PriceAgreementRow[]>('*');

      await this.audit.record(
        {
          customerId: row.customer_id,
          entityType: 'sal_price_agreement',
          entityId: id,
          eventType: 'price_agreement_cancelled',
          before: { status: row.status },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return updated;
    });
  }

  async list(
    query: ListPriceAgreementsQueryDto,
  ): Promise<PageResult<PriceAgreementRow & { item_name: string }>> {
    const { page, limit } = pageOf(query);
    const base = this.db()('sal_price_agreements as a')
      .withSchema(APP)
      .join('mnu_items as i', 'i.id', 'a.item_id');

    if (query.customer_id) base.where('a.customer_id', query.customer_id);
    if (query.item_id) base.where('a.item_id', query.item_id);
    if (query.status) base.where('a.status', query.status);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('a.id as count');
    const items = await base
      .clone()
      .select<(PriceAgreementRow & { item_name: string })[]>(
        'a.*',
        'i.name as item_name',
      )
      .orderBy('a.valid_from', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* ----------------------------- lookup --------------------------- */

  /* the price a SAL document line starts with (used by invoices / quotes) */
  async resolve(
    db: Knex | Knex.Transaction,
    customerId: string,
    itemId: string,
    date: string,
  ): Promise<ResolvedPrice> {
    const item = await this.requireItem(db, itemId);
    const agreement = await db('sal_price_agreements')
      .withSchema(APP)
      .where({ customer_id: customerId, item_id: itemId, status: 'active' })
      .andWhere('valid_from', '<=', date)
      .andWhere((builder) => {
        void builder.whereNull('valid_to').orWhere('valid_to', '>=', date);
      })
      .select<PriceAgreementRow[]>('*')
      .first();

    if (agreement) {
      return {
        unit_price: s4(agreement.agreed_price),
        source: 'agreement',
        agreement_id: agreement.id,
        base_price: s4(item.base_price),
        warning: null,
      };
    }

    const expired = await db('sal_price_agreements')
      .withSchema(APP)
      .where({ customer_id: customerId, item_id: itemId })
      .whereIn('status', ['active', 'expired'])
      .andWhere('valid_to', '<', date)
      .select<{ id: string }[]>('id')
      .first();

    return {
      unit_price: s4(item.base_price),
      source: 'item',
      agreement_id: null,
      base_price: s4(item.base_price),
      warning: expired ? 'PRICE_AGREEMENT_EXPIRED' : null,
    };
  }

  /* daily job: agreements past valid_to */
  async expireOld(): Promise<number> {
    return this.db()('sal_price_agreements')
      .withSchema(APP)
      .where({ status: 'active' })
      .andWhere('valid_to', '<', todayYmd())
      .update({ status: 'expired' });
  }

  /* ----------------------------- helpers -------------------------- */

  private async lock(
    trx: Knex.Transaction,
    id: string,
  ): Promise<PriceAgreementRow> {
    const row = await trx('sal_price_agreements')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<PriceAgreementRow[]>('*')
      .first();

    if (!row) {
      throw notFound(
        'SAL_PRICE_AGREEMENT_NOT_FOUND',
        'Price agreement was not found.',
      );
    }

    return row;
  }

  private async requireItem(
    db: Knex | Knex.Transaction,
    itemId: string,
  ): Promise<ItemLite> {
    const item = await db('mnu_items')
      .withSchema(APP)
      .where({ id: itemId })
      .select<ItemLite[]>('id', 'name', 'base_price', 'status', 'is_open_price')
      .first();

    if (!item) throw notFound('SAL_ITEM_NOT_FOUND', 'Menu item was not found.');

    return item;
  }

  private async assertNoOverlap(
    trx: Knex.Transaction,
    customerId: string,
    itemId: string,
    from: string,
    to: string | null,
    exceptId: string | null,
  ): Promise<void> {
    const query = trx('sal_price_agreements')
      .withSchema(APP)
      .where({ customer_id: customerId, item_id: itemId })
      .whereIn('status', ['active', 'pending_approval'])
      .andWhere((builder) => {
        void builder.whereNull('valid_to').orWhere('valid_to', '>=', from);
      });

    if (to) query.andWhere('valid_from', '<=', to);
    if (exceptId) query.whereNot({ id: exceptId });

    const clash = await query.select<{ id: string }[]>('id').first();

    if (clash) {
      throw conflict(
        'SAL_PRICE_AGREEMENT_OVERLAP',
        'Another agreement for this customer and item covers part of this period.',
        { agreement_id: clash.id },
      );
    }
  }
}
