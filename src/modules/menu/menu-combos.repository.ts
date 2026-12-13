import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  Combo,
  ComboBarcode,
  ComboSlot,
  ComboSlotItem,
} from './menu-combos.types';
import type { ItemModifierLink, ItemStatus, MenuItem } from './menu.types';
import { imageUrlColumn } from './menu.repository';

const S = 'app';

type Db = Knex | Knex.Transaction;

async function first<T>(query: Knex.QueryBuilder): Promise<T | undefined> {
  const row: unknown = await query.first();

  return row as T | undefined;
}

async function many<T>(query: Knex.QueryBuilder): Promise<T[]> {
  const rows: unknown = await query;

  return rows as T[];
}

/*
 * MNU part A-3 — combos and the branch menu queries.
 */
@Injectable()
export class MenuCombosRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  listCombos(filters: {
    status?: ItemStatus;
    branch_id?: string;
  }): Promise<Combo[]> {
    const query = this.comboViewQuery().orderBy([
      { column: 'c.sort_order' },
      { column: 'c.created_at' },
    ]);

    if (filters.status) void query.where('c.status', filters.status);
    else void query.whereNot('c.status', 'archived');

    if (filters.branch_id) {
      const branchId = filters.branch_id;
      void query.where((builder) => {
        void builder.whereNull('c.branch_id').orWhere('c.branch_id', branchId);
      });
    }

    return many(query);
  }

  findComboView(id: string): Promise<Combo | undefined> {
    return first(this.comboViewQuery().where('c.id', id));
  }

  private comboViewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.mnu_combos as c`)
      .select(
        'c.*',
        this.knex.raw('(c.image_path IS NOT NULL) AS has_image'),
        imageUrlColumn(this.knex, 'c'),
      );
  }

  /* ------------------------------ barcodes ------------------------ */

  listBarcodes(comboIds: string[]): Promise<ComboBarcode[]> {
    if (comboIds.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.mnu_combo_barcodes`)
        .select(
          'id',
          'combo_id',
          'barcode',
          'barcode_type',
          'is_primary',
          'created_at',
        )
        .whereIn('combo_id', comboIds)
        .orderBy([
          { column: 'is_primary', order: 'desc' },
          { column: 'created_at' },
        ]),
    );
  }

  async insertBarcode(db: Db, data: Record<string, unknown>): Promise<void> {
    await db('mnu_combo_barcodes').withSchema(S).insert(data);
  }

  async clearPrimaryBarcode(db: Db, comboId: string): Promise<void> {
    await db('mnu_combo_barcodes')
      .withSchema(S)
      .where({ combo_id: comboId, is_primary: true })
      .update({ is_primary: false });
  }

  deleteBarcode(comboId: string, barcodeId: string): Promise<number> {
    return this.knex('mnu_combo_barcodes')
      .withSchema(S)
      .where({ id: barcodeId, combo_id: comboId })
      .delete();
  }

  async findComboIdByBarcode(barcode: string): Promise<string | null> {
    const row = await first<{ combo_id: string }>(
      this.knex
        .from(`${S}.mnu_combo_barcodes`)
        .select('combo_id')
        .where({ barcode }),
    );

    return row?.combo_id ?? null;
  }

  /*
   * A barcode is unique across items and combos.
   */
  async barcodeInUse(barcode: string): Promise<boolean> {
    const result: unknown = await this.knex.raw(
      `SELECT EXISTS (SELECT 1 FROM ${S}.mnu_item_barcodes WHERE barcode = ?)
           OR EXISTS (SELECT 1 FROM ${S}.mnu_combo_barcodes WHERE barcode = ?) AS used`,
      [barcode, barcode],
    );

    return (result as { rows: { used: boolean }[] }).rows[0]?.used === true;
  }

  findCombo(db: Db, id: string): Promise<Combo | undefined> {
    const query = db.from(`${S}.mnu_combos`).select('*').where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  async insertCombo(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('mnu_combos')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  async updateCombo(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('mnu_combos')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  listSlots(db: Db, comboIds: string[]): Promise<ComboSlot[]> {
    if (comboIds.length === 0) return Promise.resolve([]);

    return many(
      db
        .from(`${S}.mnu_combo_slots`)
        .select('*')
        .whereIn('combo_id', comboIds)
        .orderBy([{ column: 'sort_order' }, { column: 'name' }]),
    );
  }

  findSlot(
    db: Db,
    comboId: string,
    slotId: string,
  ): Promise<ComboSlot | undefined> {
    return first(
      db
        .from(`${S}.mnu_combo_slots`)
        .select('*')
        .where({ id: slotId, combo_id: comboId }),
    );
  }

  async insertSlot(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('mnu_combo_slots')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  async updateSlot(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('mnu_combo_slots').withSchema(S).where({ id }).update(data);
  }

  async deleteSlot(db: Db, id: string): Promise<void> {
    await db('mnu_combo_slots').withSchema(S).where({ id }).delete();
  }

  listSlotItems(db: Db, slotIds: string[]): Promise<ComboSlotItem[]> {
    if (slotIds.length === 0) return Promise.resolve([]);

    return many(
      db
        .from(`${S}.mnu_combo_slot_items as si`)
        .join(`${S}.mnu_items as i`, 'i.id', 'si.item_id')
        .select(
          'si.id',
          'si.combo_slot_id',
          'si.item_id',
          'i.name as item_name',
          'i.names as item_names',
          'i.status as item_status',
          'si.price_delta',
          'si.sort_order',
          'si.choice_id',
          'si.preset_modifiers',
          'si.extra_price',
        )
        .whereIn('si.combo_slot_id', slotIds)
        .orderBy([{ column: 'si.sort_order' }, { column: 'i.name' }]),
    );
  }

  async insertSlotItems(
    db: Db,
    rows: Record<string, unknown>[],
  ): Promise<void> {
    if (rows.length > 0)
      await db('mnu_combo_slot_items').withSchema(S).insert(rows);
  }

  /* choiceId absent = every choice of the item */
  deleteSlotItem(
    db: Db,
    slotId: string,
    itemId: string,
    choiceId?: string,
  ): Promise<number> {
    const query = db('mnu_combo_slot_items')
      .withSchema(S)
      .where({ combo_slot_id: slotId, item_id: itemId });

    if (choiceId) void query.where({ choice_id: choiceId });

    return query.delete();
  }

  async updateSlotChoice(
    db: Db,
    slotId: string,
    choiceId: string,
    data: Record<string, unknown>,
  ): Promise<number> {
    return db('mnu_combo_slot_items')
      .withSchema(S)
      .where({ combo_slot_id: slotId, choice_id: choiceId })
      .update(data);
  }

  /* E6: the modifier groups linked to these items and their options (for preset checks) */
  listModifierLinks(
    db: Db,
    itemIds: string[],
  ): Promise<{ item_id: string; modifier_group_id: string }[]> {
    if (itemIds.length === 0) return Promise.resolve([]);

    return many(
      db
        .from(`${S}.mnu_item_modifier_groups`)
        .select('item_id', 'modifier_group_id')
        .whereIn('item_id', itemIds),
    );
  }

  listGroupsAndOptions(
    db: Db,
    groupIds: string[],
  ): Promise<{
    groups: { id: string; max_select: number }[];
    options: { id: string; modifier_group_id: string }[];
  }> {
    if (groupIds.length === 0)
      return Promise.resolve({ groups: [], options: [] });

    return Promise.all([
      many<{ id: string; max_select: number }>(
        db
          .from(`${S}.mnu_modifier_groups`)
          .select('id', 'max_select')
          .whereIn('id', groupIds),
      ),
      many<{ id: string; modifier_group_id: string }>(
        db
          .from(`${S}.mnu_modifier_options`)
          .select('id', 'modifier_group_id')
          .whereIn('modifier_group_id', groupIds),
      ),
    ]).then(([groups, options]) => ({ groups, options }));
  }

  findItems(db: Db, ids: string[]): Promise<MenuItem[]> {
    if (ids.length === 0) return Promise.resolve([]);

    return many(db.from(`${S}.mnu_items`).select('*').whereIn('id', ids));
  }

  /*
   * Checklist item #16 — every slot of these combos with its required
   * flag (min_select >= 1) and the items that can fill it, so the
   * caller can tell whether a combo can still be completed.
   */
  listSlotItemsForCombos(
    db: Db,
    comboIds: string[],
  ): Promise<
    { combo_id: string; slot_id: string; required: boolean; item_id: string }[]
  > {
    if (comboIds.length === 0) return Promise.resolve([]);

    return many(
      db
        .from(`${S}.mnu_combo_slots as s`)
        .join(`${S}.mnu_combo_slot_items as si`, 'si.combo_slot_id', 's.id')
        .select(
          's.combo_id',
          's.id as slot_id',
          this.knex.raw('s.min_select >= 1 as required'),
          'si.item_id',
        )
        .whereIn('s.combo_id', comboIds),
    );
  }

  /* ------------------------------ branch menu --------------------- */

  /*
   * Active items of the restaurant or of this branch whose category
   * chain is active.
   */
  listBranchItems(
    branchId: string,
    includeNotActive: boolean,
  ): Promise<(MenuItem & { has_image: boolean; image_url: string | null })[]> {
    const query = this.knex
      .from(`${S}.mnu_items as i`)
      .select(
        'i.*',
        this.knex.raw('(i.image_path IS NOT NULL) AS has_image'),
        imageUrlColumn(this.knex),
      )
      .where((builder) => {
        void builder.whereNull('i.branch_id').orWhere('i.branch_id', branchId);
      })
      .orderBy([{ column: 'i.sort_order' }, { column: 'i.created_at' }]);

    if (includeNotActive)
      void query.whereIn('i.status', ['active', 'inactive']);
    else void query.where('i.status', 'active');

    return many(query);
  }

  listLinksForItems(itemIds: string[]): Promise<ItemModifierLink[]> {
    if (itemIds.length === 0) return Promise.resolve([]);

    return many(
      this.knex
        .from(`${S}.mnu_item_modifier_groups`)
        .select('id', 'item_id', 'modifier_group_id', 'display_order')
        .whereIn('item_id', itemIds)
        .orderBy([{ column: 'display_order' }, { column: 'created_at' }]),
    );
  }

  /*
   * Options switched off in this branch (expired ones ignored).
   */
  async disabledOptionIds(branchId: string): Promise<Set<string>> {
    const rows = await many<{ modifier_option_id: string }>(
      this.knex
        .from(`${S}.mnu_modifier_option_branch_overrides`)
        .select('modifier_option_id')
        .where({ branch_id: branchId })
        .where((builder) => {
          void builder
            .whereNull('expires_at')
            .orWhere('expires_at', '>', this.knex.fn.now());
        }),
    );

    return new Set(rows.map((row) => row.modifier_option_id));
  }
}
