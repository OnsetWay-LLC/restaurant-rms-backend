import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import type {
  BranchMenu,
  BranchMenuCategory,
  BranchMenuItem,
} from '../../menu/menu-combos.types';
import type { SalesChannel } from '../../menu/menu-config.types';

import type {
  CreateQuickNoteDto,
  FavoritesQueryDto,
  PinFavoriteDto,
  PluLookupQueryDto,
  QuickNotesQueryDto,
  SetPluDto,
  UpdateQuickNoteDto,
  WasteQueryDto,
} from './dto/wave.dto';
import { PosMenuService } from './pos-menu.service';

const APP = 'app';
const RECENT_DAYS = 14;
const DEFAULT_LIMIT = 12;
const DEFAULT_DAYS = 30;

export interface QuickNoteRow {
  id: string;
  branch_id: string | null;
  text: string;
  sort_order: number;
  is_active: boolean;
  created_by: string;
  created_at: Date;
  updated_at: Date | null;
}

export interface PluRow {
  id: string;
  branch_id: string;
  item_id: string;
  code: string;
  created_by: string;
  created_at: Date;
}

interface ItemQty {
  item_id: string;
  qty: string;
}

interface ItemSeen {
  item_id: string;
  last_at: Date;
}

export interface WasteRow {
  id: string;
  order_id: string;
  line_id: string;
  item_id: string;
  item_name: string;
  quantity: string;
  cost: string;
  reason_code: string;
  reason: string | null;
  business_date: string;
  created_by: string;
  approved_by: string | null;
  created_at: Date;
}

function isUnique(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

function collect(
  categories: BranchMenuCategory[],
  out: Map<string, BranchMenuItem>,
): void {
  for (const category of categories) {
    for (const item of category.items) out.set(item.id, item);

    collect(category.children, out);
  }
}

/*
 * Order-taking helpers (W2_POS): quick-notes catalog (FR-POS-044), favorites /
 * best sellers / recent (FR-POS-036), PLU quick code (FR-POS-035) and the
 * waste report of FR-POS-054.
 */
@Injectable()
export class WaveCatalogService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly posMenu: PosMenuService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------- quick notes ---------- */

  async listNotes(query: QuickNotesQueryDto, scope: DataScope) {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    const items = await this.db()('pos_quick_notes')
      .withSchema(APP)
      .modify((q) => {
        if (query.include_inactive !== 'true') void q.where('is_active', true);

        void q.where((w) => {
          void w.whereNull('branch_id');

          if (query.branch_id) void w.orWhere('branch_id', query.branch_id);
        });
      })
      .orderBy([{ column: 'sort_order' }, { column: 'text' }])
      .select<QuickNoteRow[]>('*');

    return { items };
  }

  async createNote(dto: CreateQuickNoteDto, userId: string, scope: DataScope) {
    if (dto.branch_id) {
      assertBranchInScope(scope, dto.branch_id);
    } else if (!scope.all_branches) {
      assertBranchInScope(scope, null);
    }

    try {
      const [row] = await this.db()('pos_quick_notes')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id ?? null,
          text: dto.text.trim(),
          sort_order: dto.sort_order ?? 0,
          created_by: userId,
        })
        .returning<QuickNoteRow[]>('*');

      return row;
    } catch (error) {
      if (isUnique(error)) {
        throw new ConflictException({
          code: 'POS_QUICK_NOTE_EXISTS',
          message: 'This quick note already exists.',
        });
      }

      throw error;
    }
  }

  private async note(id: string, scope: DataScope): Promise<QuickNoteRow> {
    const row = await this.db()('pos_quick_notes')
      .withSchema(APP)
      .where({ id })
      .select<QuickNoteRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'POS_QUICK_NOTE_NOT_FOUND',
        message: 'The quick note was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  async updateNote(id: string, dto: UpdateQuickNoteDto, scope: DataScope) {
    await this.note(id, scope);

    const patch: Record<string, unknown> = { updated_at: new Date() };

    if (dto.text !== undefined) patch.text = dto.text.trim();
    if (dto.sort_order !== undefined) patch.sort_order = dto.sort_order;
    if (dto.is_active !== undefined) patch.is_active = dto.is_active;

    try {
      const [row] = await this.db()('pos_quick_notes')
        .withSchema(APP)
        .where({ id })
        .update(patch)
        .returning<QuickNoteRow[]>('*');

      return row;
    } catch (error) {
      if (isUnique(error)) {
        throw new ConflictException({
          code: 'POS_QUICK_NOTE_EXISTS',
          message: 'This quick note already exists.',
        });
      }

      throw error;
    }
  }

  async deleteNote(id: string, scope: DataScope) {
    await this.note(id, scope);
    await this.db()('pos_quick_notes').withSchema(APP).where({ id }).delete();

    return { id, deleted: true };
  }

  /* ---------- favorites / best sellers / recent ---------- */

  private async sellable(
    branchId: string,
    channel: SalesChannel,
  ): Promise<{ menu: BranchMenu; items: Map<string, BranchMenuItem> }> {
    const menu = await this.posMenu.menu(branchId, channel);
    const items = new Map<string, BranchMenuItem>();

    collect(menu.categories, items);

    return { menu, items };
  }

  private pickItems(
    ids: string[],
    items: Map<string, BranchMenuItem>,
    limit: number,
  ): BranchMenuItem[] {
    const out: BranchMenuItem[] = [];

    for (const id of ids) {
      const item = items.get(id);

      if (item?.available) out.push(item);

      if (out.length >= limit) break;
    }

    return out;
  }

  /*
   * Three lists for the order screen: what this user pinned, what the branch
   * sells most (paid / closed orders of the last `days`), and what this user
   * added recently. Only items on the branch menu of the channel and
   * available now are returned.
   */
  async favorites(query: FavoritesQueryDto, userId: string, scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);

    const limit = query.limit ?? DEFAULT_LIMIT;
    const days = query.days ?? DEFAULT_DAYS;
    const channel = query.channel ?? 'dine_in';
    const { menu, items } = await this.sellable(query.branch_id, channel);
    const since = new Date(Date.now() - days * 86_400_000);
    const recentSince = new Date(Date.now() - RECENT_DAYS * 86_400_000);

    const pinned = await this.db()('pos_user_favorites')
      .withSchema(APP)
      .where({ user_id: userId, branch_id: query.branch_id })
      .orderBy('created_at')
      .select<{ item_id: string }[]>('item_id');
    const best = await this.db()('pos_order_lines as l')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'l.order_id')
      .where({ 'o.branch_id': query.branch_id, 'l.status': 'active' })
      .whereIn('o.status', ['paid', 'closed'])
      .where('o.created_at', '>=', since)
      .groupBy('l.item_id')
      .orderByRaw('SUM(l.quantity) DESC')
      .limit(limit * 3)
      .select<ItemQty[]>(
        'l.item_id',
        this.db().raw('SUM(l.quantity)::text AS qty'),
      );
    const recent = await this.db()('pos_order_lines as l')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'l.order_id')
      .where({
        'o.branch_id': query.branch_id,
        'l.created_by': userId,
        'l.status': 'active',
      })
      .where('l.created_at', '>=', recentSince)
      .groupBy('l.item_id')
      .orderByRaw('MAX(l.created_at) DESC')
      .limit(limit * 3)
      .select<ItemSeen[]>(
        'l.item_id',
        this.db().raw('MAX(l.created_at) AS last_at'),
      );
    const sold = new Map(best.map((b) => [b.item_id, b.qty]));

    return {
      channel,
      /* E2: the "build your order" feature is on in this branch */
      builder_enabled: menu.builder_enabled,
      pinned: this.pickItems(
        pinned.map((p) => p.item_id),
        items,
        60,
      ),
      best_sellers: this.pickItems(
        best.map((b) => b.item_id),
        items,
        limit,
      ).map((item) => ({ ...item, sold_quantity: sold.get(item.id) ?? '0' })),
      recent: this.pickItems(
        recent.map((r) => r.item_id),
        items,
        limit,
      ),
      window_days: days,
    };
  }

  async pin(dto: PinFavoriteDto, userId: string, scope: DataScope) {
    assertBranchInScope(scope, dto.branch_id);

    const item = await this.db()('mnu_items')
      .withSchema(APP)
      .where({ id: dto.item_id })
      .select<{ id: string }[]>('id')
      .first();

    if (!item) {
      throw new UnprocessableEntityException({
        code: 'POS_ITEM_NOT_SOLD',
        message: 'This item does not exist.',
      });
    }

    await this.db()('pos_user_favorites')
      .withSchema(APP)
      .insert({
        user_id: userId,
        branch_id: dto.branch_id,
        item_id: dto.item_id,
      })
      .onConflict(['user_id', 'branch_id', 'item_id'])
      .ignore();

    return { branch_id: dto.branch_id, item_id: dto.item_id, pinned: true };
  }

  async unpin(
    branchId: string,
    itemId: string,
    userId: string,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, branchId);
    await this.db()('pos_user_favorites')
      .withSchema(APP)
      .where({ user_id: userId, branch_id: branchId, item_id: itemId })
      .delete();

    return { branch_id: branchId, item_id: itemId, pinned: false };
  }

  /* ---------- PLU ---------- */

  async lookupPlu(code: string, query: PluLookupQueryDto, scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);

    const plu = await this.db()('pos_plu_codes')
      .withSchema(APP)
      .where({ branch_id: query.branch_id, code: code.toUpperCase() })
      .select<PluRow[]>('*')
      .first();

    if (!plu) {
      throw new NotFoundException({
        code: 'POS_PLU_NOT_FOUND',
        message: 'No item has this quick code in this branch.',
      });
    }

    const { item } = await this.posMenu.item(
      query.branch_id,
      query.channel ?? 'dine_in',
      plu.item_id,
    );

    return { code: plu.code, item };
  }

  async listPlu(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    const items = await this.db()('pos_plu_codes as p')
      .withSchema(APP)
      .join('mnu_items as i', 'i.id', 'p.item_id')
      .where('p.branch_id', branchId)
      .orderBy('p.code')
      .select<(PluRow & { item_name: string })[]>('p.*', 'i.name as item_name');

    return { items };
  }

  async setPlu(dto: SetPluDto, userId: string, scope: DataScope) {
    assertBranchInScope(scope, dto.branch_id);

    const item = await this.db()('mnu_items')
      .withSchema(APP)
      .where({ id: dto.item_id })
      .select<{ id: string }[]>('id')
      .first();

    if (!item) {
      throw new UnprocessableEntityException({
        code: 'POS_ITEM_NOT_SOLD',
        message: 'This item does not exist.',
      });
    }

    const code = dto.code.toUpperCase();

    try {
      const [row] = await this.db()('pos_plu_codes')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id,
          item_id: dto.item_id,
          code,
          created_by: userId,
        })
        .onConflict(['branch_id', 'item_id'])
        .merge({ code })
        .returning<PluRow[]>('*');

      return row;
    } catch (error) {
      if (isUnique(error)) {
        throw new ConflictException({
          code: 'POS_PLU_TAKEN',
          message: 'This quick code is used by another item in the branch.',
        });
      }

      throw error;
    }
  }

  async deletePlu(id: string, scope: DataScope) {
    const row = await this.db()('pos_plu_codes')
      .withSchema(APP)
      .where({ id })
      .select<PluRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'POS_PLU_NOT_FOUND',
        message: 'The quick code was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);
    await this.db()('pos_plu_codes').withSchema(APP).where({ id }).delete();

    return { id, deleted: true };
  }

  /* ---------- waste report ---------- */

  async waste(query: WasteQueryDto, scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);

    const rows = await this.db()('pos_waste_log')
      .withSchema(APP)
      .where({ branch_id: query.branch_id })
      .modify((q) => {
        if (query.from) void q.where('business_date', '>=', query.from);

        if (query.to) void q.where('business_date', '<=', query.to);
      })
      .orderBy('created_at', 'desc')
      .limit(500)
      .select<WasteRow[]>('*');
    const byReason = new Map<
      string,
      { quantity: Decimal; cost: Decimal; count: number }
    >();
    let totalCost = new Decimal(0);

    for (const r of rows) {
      const entry = byReason.get(r.reason_code) ?? {
        quantity: new Decimal(0),
        cost: new Decimal(0),
        count: 0,
      };

      entry.quantity = entry.quantity.plus(r.quantity);
      entry.cost = entry.cost.plus(r.cost);
      entry.count += 1;
      totalCost = totalCost.plus(r.cost);
      byReason.set(r.reason_code, entry);
    }

    return {
      items: rows,
      total_cost: totalCost.toFixed(3),
      by_reason: [...byReason.entries()].map(([reason_code, v]) => ({
        reason_code,
        count: v.count,
        quantity: v.quantity.toFixed(3),
        cost: v.cost.toFixed(3),
      })),
    };
  }
}
