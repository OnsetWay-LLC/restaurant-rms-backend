import type { MealSelectionDto } from '../menu/dto/meal.dto';
import { Injectable, NotFoundException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { picksOfSnapshot } from '../menu/menu-builder.service';
import { DatabaseService } from '../../database/database.service';
import { WalletService } from '../crm/wallet/wallet.service';
import { LoyaltyService } from '../loyalty/points/loyalty.service';

import { DrcCartService } from './drc-cart.service';
import { DrcMenuService, findItem } from './drc-menu.service';
import { DrcSettingsService } from './drc-settings.service';
import type {
  AddressDto,
  UpdateAddressDto,
  UpdateProfileDto,
} from './dto/drc-public.dto';
import { APP, money } from './drc.constants';
import type { CustomerOrderType } from './drc.constants';
import type { AddressRow, DrcSessionContext } from './drc.types';

export interface ProfileRow {
  id: string;
  phone: string;
  name: string;
  email: string | null;
  dob: string | null;
  gender: string | null;
}

export interface PromotionRow {
  code: string;
  name_ar: string;
  name_en: string | null;
  description: string | null;
  promo_type: string;
  valid_from: Date | null;
  valid_to: Date | null;
}

interface PastLine {
  combo_id: string | null;
  combo_line_id: string | null;
  combo_selection: unknown;
  item_id: string;
  quantity: string;
  unit_price: string;
  modifiers: { group_id: string; option_id: string }[];
  builder: unknown;
  notes: string | null;
}

const ADDRESS_COLUMNS = [
  'id',
  'label',
  'line1',
  'line2',
  'city',
  'area',
  'building',
  'notes',
  'latitude',
  'longitude',
  'is_default',
  'created_at',
  'updated_at',
];

function addressView(row: AddressRow) {
  return {
    id: row.id,
    label: row.label,
    line1: row.line1,
    line2: row.line2,
    city: row.city,
    area: row.area,
    building: row.building,
    notes: row.notes,
    latitude: row.latitude === null ? null : Number(row.latitude),
    longitude: row.longitude === null ? null : Number(row.longitude),
    is_default: row.is_default,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/*
 * FR-DRC-007 / 010 / 011 / 013 - the customer's own account: profile,
 * address book (coordinates mandatory), reorder and favourites with an
 * availability + price re-check, loyalty summary and offers.
 */
@Injectable()
export class DrcAccountService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: DrcSettingsService,
    private readonly menu: DrcMenuService,
    private readonly cart: DrcCartService,
    private readonly loyalty: LoyaltyService,
    private readonly wallet: WalletService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private cid(session: DrcSessionContext): string {
    return session.customer_id as string;
  }

  /* ---------------- profile ---------------- */

  async me(session: DrcSessionContext) {
    const row = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ id: this.cid(session) })
      .select<ProfileRow[]>('id', 'phone', 'name', 'email', 'dob', 'gender')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'DRC_CUSTOMER_NOT_FOUND',
        message: 'The account was not found.',
      });
    }

    return row;
  }

  async updateMe(session: DrcSessionContext, dto: UpdateProfileDto) {
    const patch: Record<string, unknown> = {};

    if (dto.name !== undefined) patch.name = dto.name.trim();
    if (dto.email !== undefined) patch.email = dto.email;
    if (dto.dob !== undefined) patch.dob = dto.dob;
    if (dto.gender !== undefined) patch.gender = dto.gender;

    if (Object.keys(patch).length > 0) {
      await this.db()('crm_customers')
        .withSchema(APP)
        .where({ id: this.cid(session) })
        .update({ ...patch, updated_at: new Date() });
    }

    return this.me(session);
  }

  /* ---------------- addresses ---------------- */

  async addresses(session: DrcSessionContext) {
    const rows = await this.db()('crm_customer_addresses')
      .withSchema(APP)
      .where({ customer_id: this.cid(session) })
      .orderBy([
        { column: 'is_default', order: 'desc' },
        { column: 'created_at' },
      ])
      .select<AddressRow[]>(ADDRESS_COLUMNS);

    return rows.map(addressView);
  }

  async addAddress(session: DrcSessionContext, dto: AddressDto) {
    const customerId = this.cid(session);
    const id = await this.db().transaction(async (trx) => {
      const count = await trx('crm_customer_addresses')
        .withSchema(APP)
        .where({ customer_id: customerId })
        .count<{ count: string }[]>('id as count')
        .first();
      const first = Number(count?.count ?? 0) === 0;
      const [row] = await trx('crm_customer_addresses')
        .withSchema(APP)
        .insert({
          customer_id: customerId,
          label: dto.label ?? 'home',
          line1: dto.line1,
          line2: dto.line2 ?? null,
          city: dto.city ?? null,
          area: dto.area ?? null,
          building: dto.building ?? null,
          notes: dto.notes ?? null,
          latitude: dto.latitude,
          longitude: dto.longitude,
          is_default: first,
        })
        .returning<{ id: string }[]>('id');

      return row.id;
    });

    return this.oneAddress(session, id);
  }

  private async oneAddress(session: DrcSessionContext, id: string) {
    const row = await this.db()('crm_customer_addresses')
      .withSchema(APP)
      .where({ id, customer_id: this.cid(session) })
      .select<AddressRow[]>(ADDRESS_COLUMNS)
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'DRC_ADDRESS_NOT_FOUND',
        message: 'The address was not found.',
      });
    }

    return addressView(row);
  }

  async updateAddress(
    session: DrcSessionContext,
    id: string,
    dto: UpdateAddressDto,
  ) {
    await this.oneAddress(session, id);

    const patch: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(dto)) {
      if (value !== undefined) patch[key] = value;
    }

    if (Object.keys(patch).length > 0) {
      await this.db()('crm_customer_addresses')
        .withSchema(APP)
        .where({ id, customer_id: this.cid(session) })
        .update({ ...patch, updated_at: new Date() });
    }

    return this.oneAddress(session, id);
  }

  async setDefaultAddress(session: DrcSessionContext, id: string) {
    await this.oneAddress(session, id);
    await this.db().transaction(async (trx) => {
      await trx('crm_customer_addresses')
        .withSchema(APP)
        .where({ customer_id: this.cid(session) })
        .update({ is_default: false });
      await trx('crm_customer_addresses')
        .withSchema(APP)
        .where({ id })
        .update({ is_default: true });
    });

    return this.addresses(session);
  }

  async deleteAddress(session: DrcSessionContext, id: string) {
    const gone = await this.oneAddress(session, id);

    await this.db()('crm_customer_addresses')
      .withSchema(APP)
      .where({ id, customer_id: this.cid(session) })
      .delete();

    /* the default moves to the oldest remaining address */
    if (gone.is_default) {
      const next = await this.db()('crm_customer_addresses')
        .withSchema(APP)
        .where({ customer_id: this.cid(session) })
        .orderBy('created_at', 'asc')
        .select<{ id: string }[]>('id')
        .first();

      if (next) {
        await this.db()('crm_customer_addresses')
          .withSchema(APP)
          .where({ id: next.id })
          .update({ is_default: true });
      }
    }

    return { deleted: true };
  }

  /* ---------------- favourites ---------------- */

  async addFavorite(session: DrcSessionContext, itemId: string) {
    const exists = await this.db()('mnu_items')
      .withSchema(APP)
      .where({ id: itemId })
      .select<{ id: string }[]>('id')
      .first();

    if (!exists) {
      throw new NotFoundException({
        code: 'DRC_ITEM_NOT_FOUND',
        message: 'The item was not found.',
      });
    }

    await this.db()('drc_favorites')
      .withSchema(APP)
      .insert({ customer_id: this.cid(session), item_id: itemId })
      .onConflict(['customer_id', 'item_id'])
      .ignore();

    return { item_id: itemId, favorite: true };
  }

  async removeFavorite(session: DrcSessionContext, itemId: string) {
    await this.db()('drc_favorites')
      .withSchema(APP)
      .where({ customer_id: this.cid(session), item_id: itemId })
      .delete();

    return { item_id: itemId, favorite: false };
  }

  /* BR-DRC-08: shown with today's availability and today's price in the chosen branch */
  async favorites(
    session: DrcSessionContext,
    branchCode: string | undefined,
    type: CustomerOrderType = 'delivery',
  ) {
    const rows = await this.db()('drc_favorites')
      .withSchema(APP)
      .where({ customer_id: this.cid(session) })
      .orderBy('created_at', 'desc')
      .select<{ item_id: string }[]>('item_id');

    if (!branchCode) {
      return {
        branch_code: null,
        items: rows.map((r) => ({ item_id: r.item_id })),
      };
    }

    const { branch } = await this.settings.onlineBranchByCode(branchCode);
    const menu = await this.menu.branchMenu(
      branch.id,
      this.cart.channelOf(type),
    );

    return {
      branch_code: branch.code,
      items: rows.map((r) => {
        const item = findItem(menu.categories, r.item_id);

        return item
          ? {
              item_id: r.item_id,
              name: item.name,
              names: item.names,
              image_url: item.image_url,
              price: item.price === null ? null : money(item.price),
              available:
                item.available && item.price !== null && !item.is_open_price,
              unavailable_reason: item.unavailable_reason,
              allergens: item.allergens,
            }
          : {
              item_id: r.item_id,
              available: false,
              unavailable_reason: 'NOT_ON_MENU',
            };
      }),
    };
  }

  /* ---------------- reorder ---------------- */

  /*
   * Copies the lines of a past order into the session's cart. Every line is
   * re-checked against TODAY'S menu: unavailable / removed / invalid options
   * are skipped and reported; a changed price is reported with old and new.
   */
  async reorder(session: DrcSessionContext, orderId: string) {
    const order = await this.db()('drc_orders')
      .withSchema(APP)
      .where({ id: orderId, customer_id: this.cid(session) })
      .select<
        { id: string; branch_id: string; order_type: CustomerOrderType }[]
      >('id', 'branch_id', 'order_type')
      .first();

    if (!order) {
      throw new NotFoundException({
        code: 'DRC_ORDER_NOT_FOUND',
        message: 'The order was not found.',
      });
    }

    const branch = await this.settings.branchById(order.branch_id);
    const settings = await this.settings.get(branch.id);
    const lines = await this.db()('drc_order_lines')
      .withSchema(APP)
      .where({ order_id: order.id })
      .orderBy('line_no', 'asc')
      .select<PastLine[]>(
        'combo_id',
        'combo_line_id',
        'combo_selection',
        'item_id',
        'quantity',
        'unit_price',
        'modifiers',
        'builder',
        'notes',
      );
    const menu = settings.online_enabled
      ? await this.menu.branchMenu(
          branch.id,
          this.cart.channelOf(order.order_type),
        )
      : null;
    const added: { item_id: string; name: string }[] = [];
    const skipped: { item_id: string; reason: string }[] = [];
    const priceChanged: {
      item_id: string;
      name: string;
      old_price: string;
      new_price: string;
    }[] = [];

    await this.cart.update(session, {
      branch_code: branch.code,
      order_type: order.order_type,
    });
    await this.cart.clear(session);

    for (const line of lines) {
      /* E8: a meal = several rows; only the carrier row (it holds the selection) is re-added */
      if (line.combo_line_id && !line.combo_selection) continue;

      if (line.combo_line_id && line.combo_selection && line.combo_id) {
        try {
          await this.cart.addLine(session, {
            item_id: line.item_id,
            combo_id: line.combo_id,
            quantity: Number(line.quantity),
            combo: line.combo_selection as MealSelectionDto,
            notes: line.notes ?? undefined,
          });
          added.push({ item_id: line.combo_id, name: 'meal' });
        } catch (error) {
          const code =
            (error as { getResponse?: () => { code?: string } }).getResponse?.()
              .code ?? 'DRC_ITEM_UNAVAILABLE';

          skipped.push({ item_id: line.combo_id, reason: code });
        }

        continue;
      }

      const item = menu ? findItem(menu.categories, line.item_id) : null;

      if (!item) {
        skipped.push({ item_id: line.item_id, reason: 'NOT_ON_MENU' });
        continue;
      }

      try {
        await this.cart.addLine(session, {
          item_id: line.item_id,
          quantity: Number(line.quantity),
          modifiers: line.modifiers,
          builder: picksOfSnapshot(line.builder) ?? undefined,
          notes: line.notes ?? undefined,
        });
        added.push({ item_id: item.id, name: item.name });

        if (
          item.price !== null &&
          !new Decimal(item.price).eq(line.unit_price)
        ) {
          priceChanged.push({
            item_id: item.id,
            name: item.name,
            old_price: money(line.unit_price),
            new_price: money(item.price),
          });
        }
      } catch (error) {
        const code =
          (error as { getResponse?: () => { code?: string } }).getResponse?.()
            .code ?? 'DRC_ITEM_UNAVAILABLE';

        skipped.push({ item_id: line.item_id, reason: code });
      }
    }

    return {
      reorder_report: { added, skipped, price_changed: priceChanged },
      cart: await this.cart.view(session),
    };
  }

  /* ---------------- loyalty & offers ---------------- */

  async loyaltySummary(session: DrcSessionContext) {
    const customerId = this.cid(session);
    const [points, wallet] = await Promise.all([
      this.loyalty.getCustomerLoyalty(customerId, 'full'),
      this.wallet.get(customerId),
    ]);

    return {
      points,
      wallet: { balance: wallet.balance, updated_at: wallet.updated_at },
    };
  }

  /* promotions that apply by themselves (no coupon) and are live now */
  async offers(branchCode?: string) {
    let branchId: string | null = null;

    if (branchCode)
      branchId = (await this.settings.branchByCode(branchCode)).id;

    const q = this.db()('prm_promotions as p')
      .withSchema(APP)
      .where('p.status', 'active')
      .where('p.requires_coupon', false)
      .where((b) => {
        void b
          .whereNull('p.valid_from')
          .orWhere('p.valid_from', '<=', this.db().fn.now());
      })
      .where((b) => {
        void b
          .whereNull('p.valid_to')
          .orWhere('p.valid_to', '>=', this.db().fn.now());
      });

    if (branchId) {
      const id = branchId;

      void q
        .where((b) => {
          void b
            .where('p.all_branches', true)
            .orWhereExists(
              this.db()('prm_promotion_branches as pb')
                .withSchema(APP)
                .whereRaw('pb.promotion_id = p.id')
                .where({ 'pb.branch_id': id, 'pb.scope_mode': 'include' }),
            );
        })
        .whereNotExists(
          this.db()('prm_promotion_branches as px')
            .withSchema(APP)
            .whereRaw('px.promotion_id = p.id')
            .where({ 'px.branch_id': id, 'px.scope_mode': 'exclude' }),
        );
    }

    const rows = await q
      .orderBy('p.priority', 'asc')
      .select<PromotionRow[]>(
        'p.code',
        'p.name_ar',
        'p.name_en',
        'p.description',
        'p.promo_type',
        'p.valid_from',
        'p.valid_to',
      );

    return rows;
  }
}
