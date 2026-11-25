import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  CustomsLineFact,
  PriorReturnFact,
  ReturnClass,
} from './tax-engine.types';
import type { TemplateBoxRow, TemplateRow } from './tax-template.mapper';

const S = 'app';

/* ------------------------------ row types --------------------------- */

export interface RegimeRow {
  id: string;
  code: string;
  country_code: string;
  tax_kind: string;
  name_ar: string;
  name_en: string;
  tax_name_ar: string;
  tax_name_en: string;
  authority_ar: string | null;
  authority_en: string | null;
  notes: string | null;
  is_active: boolean;
  is_system: boolean;
  created_at: Date;
  updated_at: Date | null;
}

export interface RegimeRateRow {
  id: string;
  regime_id: string;
  code: string;
  name_ar: string;
  name_en: string;
  treatment: string;
  rate_value: string;
  effective_from: string;
  effective_to: string | null;
  source: string | null;
  cancelled_at: Date | null;
}

export interface AssignmentRow {
  id: string;
  template_code: string;
  country_code: string | null;
  branch_id: string | null;
  effective_from: string;
  effective_to: string | null;
  note: string | null;
  created_at: Date;
  cancelled_at: Date | null;
}

export interface SpecialGroupRow {
  id: string;
  code: string;
  name_ar: string;
  name_en: string;
  calc_method: 'ad_valorem' | 'specific';
  unit: string | null;
  country_code: string;
  is_active: boolean;
  notes: string | null;
}

export interface SpecialRateRow {
  id: string;
  group_id: string;
  rate_value: string;
  effective_from: string;
  effective_to: string | null;
  reference: string | null;
  cancelled_at: Date | null;
}

export interface ReturnClassRow {
  tax_group_code: string;
  return_class: ReturnClass;
  note: string | null;
  updated_at: Date;
}

export interface CustomsRow {
  id: string;
  book_branch_id: string;
  branch_id: string | null;
  declaration_no: string;
  declaration_type: 'import' | 'imported_service' | 'export';
  declaration_date: string;
  customs_center: string | null;
  supplier_name: string | null;
  supplier_country: string | null;
  currency_code: string | null;
  foreign_amount: string | null;
  exchange_rate: string | null;
  status: 'draft' | 'posted' | 'void';
  tax_deferred: boolean;
  deferral_decision_ref: string | null;
  deferred_until: string | null;
  pur_invoice_id: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: Date;
  posted_at: Date | null;
  voided_at: Date | null;
  void_reason: string | null;
}

export interface CustomsLineRow {
  id: string;
  declaration_id: string;
  line_no: number;
  description: string | null;
  hs_code: string | null;
  treatment: 'standard' | 'zero_rated' | 'exempt';
  tax_group_code: string | null;
  tax_rate: string;
  value: string;
  duty_amount: string;
  tax_amount: string;
  special_group_id: string | null;
  special_tax_amount: string;
  target: 'inventory' | 'asset' | 'expense';
}

export interface AdjustmentRow {
  id: string;
  book_branch_id: string;
  branch_id: string | null;
  template_code: string;
  direction: 'in_favour_registrant' | 'in_favour_department';
  adjustment_date: string;
  amount: string;
  reason: string;
  reference: string | null;
  status: 'active' | 'void';
  created_by: string | null;
  created_at: Date;
  voided_at: Date | null;
  void_reason: string | null;
}

export interface EventRow {
  id: string;
  return_id: string;
  event: string;
  actor: string | null;
  occurred_at: Date;
  details: Record<string, unknown>;
}

export interface LockRow {
  id: string;
  book_branch_id: string;
  template_code: string;
  period_from: string;
  period_to: string;
  return_id: string;
  locked_by: string | null;
  locked_at: Date;
  released_at: Date | null;
  released_by: string | null;
  release_reason: string | null;
}

export interface SpecialTagRow {
  scope: 'menu_item' | 'inventory_item';
  item_id: string;
  special_group_id: string;
  special_group_code: string;
  item_name: string | null;
  item_sku: string | null;
}

export interface ItemSearchRow {
  item_id: string;
  name: string;
  sku: string | null;
  special_group_id: string | null;
  special_group_code: string | null;
}

/* a special group with the rate valid on a date */
export interface SpecialGroupRate {
  group_id: string;
  code: string;
  calc_method: 'ad_valorem' | 'specific';
  rate: string;
}

/* a purchase line of a tagged inventory item */
export interface SpecialPurchaseLine {
  document_id: string;
  treatment: string;
  review_status: 'eligible' | 'not_eligible' | 'unreviewed';
  net_amount: string;
  qty: string;
  special_group_id: string;
}

type Db = Knex | Knex.Transaction;

@Injectable()
export class TaxEngineRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.knex.transaction(handler);
  }

  /* ------------------------------ regimes ----------------------------- */

  listRegimes(filter: {
    country_code?: string;
    tax_kind?: string;
  }): Promise<RegimeRow[]> {
    const q = this.knex<RegimeRow>('tax_regimes').withSchema(S);

    if (filter.country_code) q.where('country_code', filter.country_code);
    if (filter.tax_kind) q.where('tax_kind', filter.tax_kind);

    return q.orderBy('country_code').orderBy('code');
  }

  findRegime(id: string, db: Db = this.knex): Promise<RegimeRow | undefined> {
    return db<RegimeRow>('tax_regimes').withSchema(S).where({ id }).first();
  }

  findRegimeByCode(
    code: string,
    db: Db = this.knex,
  ): Promise<RegimeRow | undefined> {
    return db<RegimeRow>('tax_regimes').withSchema(S).where({ code }).first();
  }

  async regimeCodes(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();

    const rows = await this.knex('tax_regimes')
      .withSchema(S)
      .whereIn('id', ids)
      .select<{ id: string; code: string }[]>('id', 'code');

    return new Map(rows.map((r) => [r.id, r.code]));
  }

  async insertRegime(
    db: Db,
    data: Record<string, unknown>,
  ): Promise<RegimeRow> {
    const rows = await db<RegimeRow>('tax_regimes')
      .withSchema(S)
      .insert(data as never)
      .returning('*');

    return rows[0];
  }

  async updateRegime(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('tax_regimes')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: db.fn.now() });
  }

  ratesOf(regimeId: string, db: Db = this.knex): Promise<RegimeRateRow[]> {
    return db<RegimeRateRow>('tax_regime_rates')
      .withSchema(S)
      .where({ regime_id: regimeId })
      .whereNull('cancelled_at')
      .orderBy('code')
      .orderBy('effective_from', 'desc');
  }

  findRate(id: string, db: Db = this.knex): Promise<RegimeRateRow | undefined> {
    return db<RegimeRateRow>('tax_regime_rates')
      .withSchema(S)
      .where({ id })
      .first();
  }

  async insertRate(
    db: Db,
    data: Record<string, unknown>,
  ): Promise<RegimeRateRow> {
    const rows = await db<RegimeRateRow>('tax_regime_rates')
      .withSchema(S)
      .insert(data as never)
      .returning('*');

    return rows[0];
  }

  /* closes the open-ended rate of a code the day before a new one starts */
  async closeOpenRate(
    db: Db,
    regimeId: string,
    code: string,
    newFrom: string,
  ): Promise<number> {
    const result = await db.raw<{ rowCount: number }>(
      `UPDATE ${S}.tax_regime_rates
          SET effective_to = (?::date - 1)
        WHERE regime_id = ?::uuid AND code = ? AND cancelled_at IS NULL
          AND effective_to IS NULL AND effective_from < ?::date`,
      [newFrom, regimeId, code, newFrom],
    );

    return result.rowCount;
  }

  async cancelRate(db: Db, id: string): Promise<void> {
    await db('tax_regime_rates')
      .withSchema(S)
      .where({ id })
      .update({ cancelled_at: db.fn.now() });
  }

  /* ------------------------------ templates --------------------------- */

  listTemplates(filter: {
    status?: string;
    country_code?: string;
    code?: string;
  }): Promise<TemplateRow[]> {
    const q = this.knex<TemplateRow>('tax_return_templates').withSchema(S);

    if (filter.status) q.where('status', filter.status);
    if (filter.country_code) q.where('country_code', filter.country_code);
    if (filter.code) q.where('code', filter.code);

    return q.orderBy('code').orderBy('version', 'desc');
  }

  findTemplate(
    id: string,
    db: Db = this.knex,
  ): Promise<TemplateRow | undefined> {
    return db<TemplateRow>('tax_return_templates')
      .withSchema(S)
      .where({ id })
      .first();
  }

  lockTemplate(
    trx: Knex.Transaction,
    id: string,
  ): Promise<TemplateRow | undefined> {
    return trx<TemplateRow>('tax_return_templates')
      .withSchema(S)
      .where({ id })
      .forUpdate()
      .first();
  }

  activeTemplate(
    code: string,
    db: Db = this.knex,
  ): Promise<TemplateRow | undefined> {
    return db<TemplateRow>('tax_return_templates')
      .withSchema(S)
      .where({ code, status: 'active' })
      .first();
  }

  async maxVersion(code: string, db: Db = this.knex): Promise<number> {
    const row = await db('tax_return_templates')
      .withSchema(S)
      .where({ code })
      .max<{ max: number | null }>('version as max')
      .first();

    return row?.max ?? 0;
  }

  async templateExists(code: string, db: Db = this.knex): Promise<boolean> {
    const row = await db('tax_return_templates')
      .withSchema(S)
      .where({ code })
      .first<{ id: string } | undefined>('id');

    return Boolean(row);
  }

  draftOf(code: string, db: Db = this.knex): Promise<TemplateRow | undefined> {
    return db<TemplateRow>('tax_return_templates')
      .withSchema(S)
      .where({ code, status: 'draft' })
      .first();
  }

  boxesOf(templateId: string, db: Db = this.knex): Promise<TemplateBoxRow[]> {
    return db<TemplateBoxRow>('tax_return_template_boxes')
      .withSchema(S)
      .where({ template_id: templateId })
      .orderBy('sort_order');
  }

  async insertTemplate(
    db: Db,
    header: Record<string, unknown>,
    boxes: (id: string) => Record<string, unknown>[],
  ): Promise<string> {
    const rows = await db('tax_return_templates')
      .withSchema(S)
      .insert(header)
      .returning<{ id: string }[]>('id');
    const id = rows[0].id;

    await db('tax_return_template_boxes').withSchema(S).insert(boxes(id));

    return id;
  }

  async replaceTemplate(
    db: Db,
    id: string,
    header: Record<string, unknown>,
    boxes: Record<string, unknown>[],
    actor: string,
  ): Promise<void> {
    await db('tax_return_templates')
      .withSchema(S)
      .where({ id })
      .update({ ...header, updated_by: actor, updated_at: db.fn.now() });
    await db('tax_return_template_boxes')
      .withSchema(S)
      .where({ template_id: id })
      .del();
    await db('tax_return_template_boxes').withSchema(S).insert(boxes);
  }

  async setTemplateStatus(
    db: Db,
    id: string,
    status: 'draft' | 'active' | 'archived',
    actor: string,
  ): Promise<void> {
    await db('tax_return_templates')
      .withSchema(S)
      .where({ id })
      .update({
        status,
        updated_by: actor,
        updated_at: db.fn.now(),
        ...(status === 'active'
          ? { activated_at: db.fn.now(), activated_by: actor }
          : {}),
      });
  }

  async deleteTemplate(db: Db, id: string): Promise<void> {
    await db('tax_return_templates').withSchema(S).where({ id }).del();
  }

  /* returns prepared with a template (to refuse deleting it) */
  async returnsUsingTemplate(
    templateId: string,
    db: Db = this.knex,
  ): Promise<number> {
    const row = await db('acc_tax_returns')
      .withSchema(S)
      .where({ template_id: templateId })
      .count<{ count: string }>('id as count')
      .first();

    return Number(row?.count ?? 0);
  }

  /* ------------------------------ assignments ------------------------- */

  listAssignments(): Promise<AssignmentRow[]> {
    return this.knex<AssignmentRow>('tax_template_assignments')
      .withSchema(S)
      .whereNull('cancelled_at')
      .orderBy('template_code')
      .orderBy('effective_from', 'desc');
  }

  async insertAssignment(
    db: Db,
    data: Record<string, unknown>,
  ): Promise<AssignmentRow> {
    const rows = await db<AssignmentRow>('tax_template_assignments')
      .withSchema(S)
      .insert(data as never)
      .returning('*');

    return rows[0];
  }

  async cancelAssignment(id: string): Promise<number> {
    return this.knex('tax_template_assignments')
      .withSchema(S)
      .where({ id })
      .whereNull('cancelled_at')
      .update({ cancelled_at: this.knex.fn.now() });
  }

  async branchCountry(branchId: string): Promise<string | null> {
    const row = await this.knex('branches')
      .withSchema(S)
      .where({ id: branchId })
      .first<{ country_code: string } | undefined>('country_code');

    return row?.country_code ?? null;
  }

  /* the codes assigned on `on` to the branch, else to its country */
  async assignedCodes(
    branchId: string | null,
    country: string | null,
    on: string,
  ): Promise<{ branch: string[]; country: string[] }> {
    const rows = await this.knex('tax_template_assignments')
      .withSchema(S)
      .whereNull('cancelled_at')
      .andWhere('effective_from', '<=', on)
      .andWhere((q) => {
        q.whereNull('effective_to').orWhere('effective_to', '>=', on);
      })
      .select<
        {
          template_code: string;
          branch_id: string | null;
          country_code: string | null;
        }[]
      >('template_code', 'branch_id', 'country_code');

    return {
      branch: rows
        .filter((r) => branchId !== null && r.branch_id === branchId)
        .map((r) => r.template_code),
      country: rows
        .filter(
          (r) =>
            r.branch_id === null &&
            country !== null &&
            r.country_code === country,
        )
        .map((r) => r.template_code),
    };
  }

  /* ------------------------------ return classes ---------------------- */

  listReturnClasses(db: Db = this.knex): Promise<ReturnClassRow[]> {
    return db<ReturnClassRow>('tax_group_return_classes')
      .withSchema(S)
      .orderBy('tax_group_code');
  }

  async setReturnClass(
    db: Db,
    code: string,
    cls: ReturnClass | null,
    note: string | null,
    actor: string,
  ): Promise<void> {
    if (cls === null) {
      await db('tax_group_return_classes')
        .withSchema(S)
        .where({ tax_group_code: code })
        .del();

      return;
    }

    await db.raw(
      `INSERT INTO ${S}.tax_group_return_classes (tax_group_code, return_class, note, updated_by, updated_at)
       VALUES (?, ?, ?, ?::uuid, now())
       ON CONFLICT (tax_group_code)
       DO UPDATE SET return_class = EXCLUDED.return_class, note = EXCLUDED.note,
                     updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [code, cls, note, actor],
    );
  }

  async taxGroupCodes(): Promise<
    { code: string; name: string | null; tax_treatment: string }[]
  > {
    const result = await this.knex.raw<{
      rows: { code: string; name: string | null; tax_treatment: string }[];
    }>(
      `SELECT code, name::text AS name, tax_treatment::text AS tax_treatment FROM ${S}.tax_groups ORDER BY code`,
    );

    return result.rows;
  }

  /* ------------------------------ special tax ------------------------- */

  async listSpecialGroups(): Promise<
    (SpecialGroupRow & { rate: string | null; rate_from: string | null })[]
  > {
    const result = await this.knex.raw<{
      rows: (SpecialGroupRow & {
        rate: string | null;
        rate_from: string | null;
      })[];
    }>(
      `SELECT g.*, r.rate_value::text AS rate, r.effective_from::text AS rate_from
         FROM ${S}.tax_special_groups g
         LEFT JOIN LATERAL (
           SELECT rate_value, effective_from FROM ${S}.tax_special_group_rates
            WHERE group_id = g.id AND cancelled_at IS NULL AND effective_from <= current_date
              AND (effective_to IS NULL OR effective_to >= current_date)
            ORDER BY effective_from DESC LIMIT 1
         ) r ON true
        ORDER BY g.code`,
    );

    return result.rows;
  }

  findSpecialGroup(
    id: string,
    db: Db = this.knex,
  ): Promise<SpecialGroupRow | undefined> {
    return db<SpecialGroupRow>('tax_special_groups')
      .withSchema(S)
      .where({ id })
      .first();
  }

  findSpecialGroupByCode(
    code: string,
    db: Db = this.knex,
  ): Promise<SpecialGroupRow | undefined> {
    return db<SpecialGroupRow>('tax_special_groups')
      .withSchema(S)
      .where({ code })
      .first();
  }

  async insertSpecialGroup(
    db: Db,
    data: Record<string, unknown>,
  ): Promise<SpecialGroupRow> {
    const rows = await db<SpecialGroupRow>('tax_special_groups')
      .withSchema(S)
      .insert(data as never)
      .returning('*');

    return rows[0];
  }

  async updateSpecialGroup(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('tax_special_groups')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: db.fn.now() });
  }

  specialRates(groupId: string, db: Db = this.knex): Promise<SpecialRateRow[]> {
    return db<SpecialRateRow>('tax_special_group_rates')
      .withSchema(S)
      .where({ group_id: groupId })
      .whereNull('cancelled_at')
      .orderBy('effective_from', 'desc');
  }

  async insertSpecialRate(
    db: Db,
    data: Record<string, unknown>,
  ): Promise<SpecialRateRow> {
    const rows = await db<SpecialRateRow>('tax_special_group_rates')
      .withSchema(S)
      .insert(data as never)
      .returning('*');

    return rows[0];
  }

  async closeOpenSpecialRate(
    db: Db,
    groupId: string,
    newFrom: string,
  ): Promise<void> {
    await db.raw(
      `UPDATE ${S}.tax_special_group_rates SET effective_to = (?::date - 1)
        WHERE group_id = ?::uuid AND cancelled_at IS NULL AND effective_to IS NULL
          AND effective_from < ?::date`,
      [newFrom, groupId, newFrom],
    );
  }

  async specialGroupInUse(id: string, db: Db = this.knex): Promise<number> {
    const result = await db.raw<{ rows: { n: string }[] }>(
      `SELECT (SELECT count(*) FROM ${S}.tax_special_item_tags WHERE special_group_id = ?::uuid)
            + (SELECT count(*) FROM ${S}.acc_customs_declaration_lines WHERE special_group_id = ?::uuid) AS n`,
      [id, id],
    );

    return Number(result.rows[0]?.n ?? 0);
  }

  /* the group rate valid on `on` for each group */
  async specialRatesOn(on: string): Promise<Map<string, SpecialGroupRate>> {
    const result = await this.knex.raw<{ rows: SpecialGroupRate[] }>(
      `SELECT g.id AS group_id, g.code, g.calc_method, r.rate_value::text AS rate
         FROM ${S}.tax_special_groups g
         JOIN LATERAL (
           SELECT rate_value FROM ${S}.tax_special_group_rates
            WHERE group_id = g.id AND cancelled_at IS NULL AND effective_from <= ?::date
              AND (effective_to IS NULL OR effective_to >= ?::date)
            ORDER BY effective_from DESC LIMIT 1
         ) r ON true`,
      [on, on],
    );

    return new Map(result.rows.map((r) => [r.group_id, r]));
  }

  async groupCodes(): Promise<Map<string, string>> {
    const rows = await this.knex('tax_special_groups')
      .withSchema(S)
      .select<{ id: string; code: string }[]>('id', 'code');

    return new Map(rows.map((r) => [r.id, r.code]));
  }

  async listTags(filter: {
    scope: 'menu_item' | 'inventory_item';
    special_group_id?: string;
    state?: 'tagged' | 'untagged';
    q?: string;
    limit: number;
    offset: number;
  }): Promise<{ items: ItemSearchRow[]; total: number }> {
    const table = filter.scope === 'menu_item' ? 'mnu_items' : 'inv_items';
    const params: Knex.Value[] = [filter.scope];
    const where: string[] = [];

    if (filter.special_group_id) {
      where.push('t.special_group_id = ?::uuid');
      params.push(filter.special_group_id);
    }

    if (filter.state === 'tagged') where.push('t.id IS NOT NULL');
    if (filter.state === 'untagged') where.push('t.id IS NULL');

    if (filter.q) {
      where.push('(i.name ILIKE ? OR i.sku ILIKE ?)');
      params.push(`%${filter.q}%`, `%${filter.q}%`);
    }

    const base = `FROM ${S}.${table} i
         LEFT JOIN ${S}.tax_special_item_tags t ON t.scope = ? AND t.item_id = i.id
         LEFT JOIN ${S}.tax_special_groups g ON g.id = t.special_group_id
        ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}`;
    const total = await this.knex.raw<{ rows: { n: string }[] }>(
      `SELECT count(*)::text AS n ${base}`,
      params,
    );
    const items = await this.knex.raw<{ rows: ItemSearchRow[] }>(
      `SELECT i.id AS item_id, i.name::text AS name, i.sku::text AS sku,
              t.special_group_id::text AS special_group_id, g.code::text AS special_group_code
         ${base}
        ORDER BY i.name
        LIMIT ${Math.trunc(filter.limit)} OFFSET ${Math.trunc(filter.offset)}`,
      params,
    );

    return { items: items.rows, total: Number(total.rows[0]?.n ?? 0) };
  }

  async existingItemIds(
    scope: 'menu_item' | 'inventory_item',
    ids: string[],
  ): Promise<Set<string>> {
    const table = scope === 'menu_item' ? 'mnu_items' : 'inv_items';
    const rows = await this.knex(table)
      .withSchema(S)
      .whereIn('id', ids)
      .select<{ id: string }[]>('id');

    return new Set(rows.map((r) => r.id));
  }

  async setTags(
    db: Db,
    scope: 'menu_item' | 'inventory_item',
    ids: string[],
    groupId: string | null,
    actor: string,
  ): Promise<void> {
    if (groupId === null) {
      await db('tax_special_item_tags')
        .withSchema(S)
        .where({ scope })
        .whereIn('item_id', ids)
        .del();

      return;
    }

    for (const id of ids) {
      await db.raw(
        `INSERT INTO ${S}.tax_special_item_tags (scope, item_id, special_group_id, created_by)
         VALUES (?, ?::uuid, ?::uuid, ?::uuid)
         ON CONFLICT (scope, item_id) DO UPDATE SET special_group_id = EXCLUDED.special_group_id`,
        [scope, id, groupId, actor],
      );
    }
  }

  async tagMap(
    scope: 'menu_item' | 'inventory_item',
  ): Promise<Map<string, string>> {
    const rows = await this.knex('tax_special_item_tags')
      .withSchema(S)
      .where({ scope })
      .select<{ item_id: string; special_group_id: string }[]>(
        'item_id',
        'special_group_id',
      );

    return new Map(rows.map((r) => [r.item_id, r.special_group_id]));
  }

  /* purchase lines of tagged inventory items (posted invoices), with the review of the document */
  async specialPurchaseLines(
    bookBranchId: string,
    from: string,
    to: string,
    branchId: string | null,
  ): Promise<SpecialPurchaseLine[]> {
    const result = await this.knex.raw<{ rows: SpecialPurchaseLine[] }>(
      `SELECT h.id::text AS document_id,
              COALESCE(g.tax_treatment, 'standard')::text AS treatment,
              COALESCE(rv.status, 'unreviewed')::text AS review_status,
              l.net_amount::text AS net_amount, l.qty::text AS qty,
              t.special_group_id::text AS special_group_id
         FROM ${S}.pur_invoice_lines l
         JOIN ${S}.pur_invoices h ON h.id = l.invoice_id AND h.status = 'posted'
         JOIN ${S}.tax_special_item_tags t ON t.scope = 'inventory_item' AND t.item_id = l.item_id
         LEFT JOIN ${S}.acc_journal_entries je ON je.id = h.journal_entry_id
         LEFT JOIN ${S}.tax_groups g ON g.code = l.tax_group_code
         LEFT JOIN ${S}.acc_tax_input_reviews rv
                ON rv.document_type = 'invoice' AND rv.document_id = h.id
        WHERE COALESCE(je.book_branch_id, ?::uuid) = ?::uuid
          AND h.invoice_date BETWEEN ?::date AND ?::date
          ${branchId ? 'AND h.branch_id = ?::uuid' : ''}`,
      [bookBranchId, bookBranchId, from, to, ...(branchId ? [branchId] : [])],
    );

    return result.rows;
  }

  /* ------------------------------ customs ----------------------------- */

  async listCustoms(filter: {
    book_branch_id: string;
    from?: string;
    to?: string;
    status?: string;
    declaration_type?: string;
    q?: string;
  }): Promise<
    (CustomsRow & {
      review_status: string;
      lines: number;
      total_value: string;
      total_tax: string;
    })[]
  > {
    const params: Knex.Value[] = [filter.book_branch_id];
    const where = ['d.book_branch_id = ?::uuid'];

    if (filter.from) {
      where.push('d.declaration_date >= ?::date');
      params.push(filter.from);
    }

    if (filter.to) {
      where.push('d.declaration_date <= ?::date');
      params.push(filter.to);
    }

    if (filter.status) {
      where.push('d.status = ?');
      params.push(filter.status);
    }

    if (filter.declaration_type) {
      where.push('d.declaration_type = ?');
      params.push(filter.declaration_type);
    }

    if (filter.q) {
      where.push('(d.declaration_no ILIKE ? OR d.supplier_name ILIKE ?)');
      params.push(`%${filter.q}%`, `%${filter.q}%`);
    }

    const result = await this.knex.raw<{
      rows: (CustomsRow & {
        review_status: string;
        lines: number;
        total_value: string;
        total_tax: string;
      })[];
    }>(
      `SELECT d.*, d.declaration_date::text AS declaration_date, d.deferred_until::text AS deferred_until,
              COALESCE(rv.status, 'unreviewed')::text AS review_status,
              (SELECT count(*)::int FROM ${S}.acc_customs_declaration_lines l WHERE l.declaration_id = d.id) AS lines,
              (SELECT COALESCE(sum(value), 0)::text FROM ${S}.acc_customs_declaration_lines l WHERE l.declaration_id = d.id) AS total_value,
              (SELECT COALESCE(sum(tax_amount), 0)::text FROM ${S}.acc_customs_declaration_lines l WHERE l.declaration_id = d.id) AS total_tax
         FROM ${S}.acc_customs_declarations d
         LEFT JOIN ${S}.acc_tax_input_reviews rv
                ON rv.document_type = 'customs_declaration' AND rv.document_id = d.id
        WHERE ${where.join(' AND ')}
        ORDER BY d.declaration_date DESC, d.declaration_no`,
      params,
    );

    return result.rows;
  }

  async findCustoms(
    id: string,
    db: Db = this.knex,
  ): Promise<CustomsRow | undefined> {
    const result = await db.raw<{ rows: CustomsRow[] }>(
      `SELECT d.*, d.declaration_date::text AS declaration_date, d.deferred_until::text AS deferred_until
         FROM ${S}.acc_customs_declarations d WHERE d.id = ?::uuid`,
      [id],
    );

    return result.rows[0];
  }

  customsLines(
    declarationId: string,
    db: Db = this.knex,
  ): Promise<CustomsLineRow[]> {
    return db<CustomsLineRow>('acc_customs_declaration_lines')
      .withSchema(S)
      .where({ declaration_id: declarationId })
      .orderBy('line_no');
  }

  async reviewOfCustoms(
    id: string,
    db: Db = this.knex,
  ): Promise<{ status: string; reason: string | null } | undefined> {
    return db('acc_tax_input_reviews')
      .withSchema(S)
      .where({ document_type: 'customs_declaration', document_id: id })
      .first<{ status: string; reason: string | null } | undefined>(
        'status',
        'reason',
      );
  }

  async insertCustoms(db: Db, data: Record<string, unknown>): Promise<string> {
    const rows = await db('acc_customs_declarations')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return rows[0].id;
  }

  async updateCustoms(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('acc_customs_declarations')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: db.fn.now() });
  }

  async replaceCustomsLines(
    db: Db,
    id: string,
    lines: Record<string, unknown>[],
  ): Promise<void> {
    await db('acc_customs_declaration_lines')
      .withSchema(S)
      .where({ declaration_id: id })
      .del();

    if (lines.length > 0)
      await db('acc_customs_declaration_lines').withSchema(S).insert(lines);
  }

  async deleteCustoms(db: Db, id: string): Promise<void> {
    await db('acc_customs_declarations').withSchema(S).where({ id }).del();
  }

  lockCustoms(
    trx: Knex.Transaction,
    id: string,
  ): Promise<CustomsRow | undefined> {
    return trx<CustomsRow>('acc_customs_declarations')
      .withSchema(S)
      .where({ id })
      .forUpdate()
      .first();
  }

  /* posted customs lines of the period with the review of their declaration */
  async customsFacts(
    bookBranchId: string,
    from: string,
    to: string,
    branchId: string | null,
  ): Promise<CustomsLineFact[]> {
    const result = await this.knex.raw<{ rows: CustomsLineFact[] }>(
      `SELECT d.id::text AS declaration_id, d.declaration_no::text AS declaration_no,
              d.declaration_type::text AS declaration_type, l.id::text AS line_id,
              l.treatment::text AS treatment, l.tax_rate::text AS tax_rate,
              l.value::text AS value, l.tax_amount::text AS tax,
              (d.tax_deferred AND d.declaration_type = 'import') AS deferred,
              COALESCE(rv.status, 'unreviewed')::text AS review_status,
              sg.code::text AS special_group_code,
              l.special_tax_amount::text AS special_tax
         FROM ${S}.acc_customs_declaration_lines l
         JOIN ${S}.acc_customs_declarations d ON d.id = l.declaration_id AND d.status = 'posted'
         LEFT JOIN ${S}.acc_tax_input_reviews rv
                ON rv.document_type = 'customs_declaration' AND rv.document_id = d.id
         LEFT JOIN ${S}.tax_special_groups sg ON sg.id = l.special_group_id
        WHERE d.book_branch_id = ?::uuid
          AND d.declaration_date BETWEEN ?::date AND ?::date
          ${branchId ? 'AND d.branch_id = ?::uuid' : ''}
        ORDER BY d.declaration_date, d.declaration_no, l.line_no`,
      [bookBranchId, from, to, ...(branchId ? [branchId] : [])],
    );

    return result.rows;
  }

  /* ------------------------------ adjustments ------------------------- */

  listAdjustments(filter: {
    book_branch_id: string;
    template_code?: string;
    from?: string;
    to?: string;
  }): Promise<AdjustmentRow[]> {
    const q = this.knex<AdjustmentRow>('acc_tax_adjustments')
      .withSchema(S)
      .where('book_branch_id', filter.book_branch_id);

    if (filter.template_code) q.where('template_code', filter.template_code);
    if (filter.from) q.where('adjustment_date', '>=', filter.from);
    if (filter.to) q.where('adjustment_date', '<=', filter.to);

    return q.orderBy('adjustment_date', 'desc').orderBy('created_at', 'desc');
  }

  findAdjustment(
    id: string,
    db: Db = this.knex,
  ): Promise<AdjustmentRow | undefined> {
    return db<AdjustmentRow>('acc_tax_adjustments')
      .withSchema(S)
      .where({ id })
      .first();
  }

  async insertAdjustment(
    db: Db,
    data: Record<string, unknown>,
  ): Promise<AdjustmentRow> {
    const rows = await db<AdjustmentRow>('acc_tax_adjustments')
      .withSchema(S)
      .insert(data as never)
      .returning('*');

    return rows[0];
  }

  async voidAdjustment(
    db: Db,
    id: string,
    actor: string,
    reason: string,
  ): Promise<void> {
    await db('acc_tax_adjustments').withSchema(S).where({ id }).update({
      status: 'void',
      voided_by: actor,
      voided_at: db.fn.now(),
      void_reason: reason,
    });
  }

  async adjustmentTotals(
    bookBranchId: string,
    templateCode: string,
    from: string,
    to: string,
    branchId: string | null,
  ): Promise<{ registrant: string; department: string; count: number }> {
    const result = await this.knex.raw<{
      rows: { registrant: string; department: string; n: string }[];
    }>(
      `SELECT COALESCE(sum(amount) FILTER (WHERE direction = 'in_favour_registrant'), 0)::text AS registrant,
              COALESCE(sum(amount) FILTER (WHERE direction = 'in_favour_department'), 0)::text AS department,
              count(*)::text AS n
         FROM ${S}.acc_tax_adjustments
        WHERE book_branch_id = ?::uuid AND template_code = ? AND status = 'active'
          AND adjustment_date BETWEEN ?::date AND ?::date
          ${branchId ? 'AND (branch_id = ?::uuid OR branch_id IS NULL)' : ''}`,
      [bookBranchId, templateCode, from, to, ...(branchId ? [branchId] : [])],
    );
    const row = result.rows[0];

    return {
      registrant: row?.registrant ?? '0',
      department: row?.department ?? '0',
      count: Number(row?.n ?? 0),
    };
  }

  /* ------------------------------ returns ----------------------------- */

  /* the last approved return of the same template code and book that ends before `from` */
  async priorFact(
    templateCode: string,
    bookBranchId: string,
    from: string,
  ): Promise<PriorReturnFact | null> {
    const row = await this.knex('acc_tax_returns')
      .withSchema(S)
      .where({ book_branch_id: bookBranchId, status: 'approved' })
      .andWhere((q) => {
        q.where('template_code', templateCode).orWhere(
          'form_code',
          templateCode,
        );
      })
      .andWhere('period_to', '<', from)
      .orderBy('period_to', 'desc')
      .first<
        | {
            id: string;
            period_to: string;
            snapshot: {
              boxes: {
                key: string;
                value?: { amount: string | null };
                tax?: { amount: string | null };
              }[];
            } | null;
          }
        | undefined
      >('id', 'period_to', 'snapshot');

    if (!row || !row.snapshot) return null;

    const boxes: PriorReturnFact['boxes'] = {};

    for (const box of row.snapshot.boxes) {
      boxes[box.key] = {
        value: box.value?.amount ?? null,
        tax: box.tax?.amount ?? null,
      };
    }

    return {
      return_id: row.id,
      period_to: String(row.period_to).slice(0, 10),
      boxes,
    };
  }

  /* approved or draft returns of the same template and book whose period overlaps [from, to] */
  async overlappingReturns(
    templateCode: string,
    bookBranchId: string,
    from: string,
    to: string,
    db: Db = this.knex,
  ): Promise<
    { id: string; status: string; period_from: string; period_to: string }[]
  > {
    const result = await db.raw<{
      rows: {
        id: string;
        status: string;
        period_from: string;
        period_to: string;
      }[];
    }>(
      `SELECT id::text AS id, status::text AS status, period_from::text AS period_from, period_to::text AS period_to
         FROM ${S}.acc_tax_returns
        WHERE book_branch_id = ?::uuid AND COALESCE(template_code, form_code) = ?
          AND status IN ('draft', 'approved')
          AND period_from <= ?::date AND period_to >= ?::date`,
      [bookBranchId, templateCode, to, from],
    );

    return result.rows;
  }

  async returnsAmending(
    id: string,
    db: Db = this.knex,
  ): Promise<{ id: string }[]> {
    return db('acc_tax_returns')
      .withSchema(S)
      .where({ amends_id: id })
      .select<{ id: string }[]>('id');
  }

  /* ------------------------------ events / locks / settings ----------- */

  async addEvent(
    db: Db,
    returnId: string,
    event: string,
    actor: string | null,
    details: Record<string, unknown>,
  ): Promise<void> {
    await db('acc_tax_return_events')
      .withSchema(S)
      .insert({
        return_id: returnId,
        event,
        actor,
        details: JSON.stringify(details),
      });
  }

  eventsOf(returnId: string): Promise<EventRow[]> {
    return this.knex<EventRow>('acc_tax_return_events')
      .withSchema(S)
      .where({ return_id: returnId })
      .orderBy('occurred_at')
      .orderBy('id');
  }

  async insertLock(
    db: Db,
    data: {
      book_branch_id: string;
      template_code: string;
      period_from: string;
      period_to: string;
      return_id: string;
      locked_by: string;
    },
  ): Promise<void> {
    await db('acc_tax_period_locks').withSchema(S).insert(data);
  }

  async releaseLocksOfReturn(
    db: Db,
    returnId: string,
    actor: string,
    reason: string,
  ): Promise<number> {
    return db('acc_tax_period_locks')
      .withSchema(S)
      .where({ return_id: returnId })
      .whereNull('released_at')
      .update({
        released_at: db.fn.now(),
        released_by: actor,
        release_reason: reason,
      });
  }

  findLock(id: string, db: Db = this.knex): Promise<LockRow | undefined> {
    return db<LockRow>('acc_tax_period_locks')
      .withSchema(S)
      .where({ id })
      .first();
  }

  async releaseLock(
    db: Db,
    id: string,
    actor: string,
    reason: string,
  ): Promise<number> {
    return db('acc_tax_period_locks')
      .withSchema(S)
      .where({ id })
      .whereNull('released_at')
      .update({
        released_at: db.fn.now(),
        released_by: actor,
        release_reason: reason,
      });
  }

  async listLocks(filter: {
    book_branch_id: string;
    state: 'active' | 'released' | 'all';
  }): Promise<LockRow[]> {
    const result = await this.knex.raw<{ rows: LockRow[] }>(
      `SELECT id::text AS id, book_branch_id::text AS book_branch_id, template_code,
              period_from::text AS period_from, period_to::text AS period_to,
              return_id::text AS return_id, locked_by::text AS locked_by, locked_at,
              released_at, released_by::text AS released_by, release_reason
         FROM ${S}.acc_tax_period_locks
        WHERE book_branch_id = ?::uuid
          ${filter.state === 'active' ? 'AND released_at IS NULL' : ''}
          ${filter.state === 'released' ? 'AND released_at IS NOT NULL' : ''}
        ORDER BY period_from DESC, locked_at DESC`,
      [filter.book_branch_id],
    );

    return result.rows;
  }

  /* the active locks that cover a date */
  async locksCovering(
    bookBranchId: string,
    date: string,
    db: Db = this.knex,
  ): Promise<LockRow[]> {
    const result = await db.raw<{ rows: LockRow[] }>(
      `SELECT id::text AS id, book_branch_id::text AS book_branch_id, template_code,
              period_from::text AS period_from, period_to::text AS period_to,
              return_id::text AS return_id, locked_by::text AS locked_by, locked_at,
              released_at, released_by::text AS released_by, release_reason
         FROM ${S}.acc_tax_period_locks
        WHERE book_branch_id = ?::uuid AND released_at IS NULL
          AND period_from <= ?::date AND period_to >= ?::date`,
      [bookBranchId, date, date],
    );

    return result.rows;
  }

  /* the active locks that overlap a range */
  async locksOverlapping(
    bookBranchId: string,
    from: string,
    to: string,
    db: Db = this.knex,
  ): Promise<LockRow[]> {
    const result = await db.raw<{ rows: LockRow[] }>(
      `SELECT id::text AS id, book_branch_id::text AS book_branch_id, template_code,
              period_from::text AS period_from, period_to::text AS period_to,
              return_id::text AS return_id, locked_by::text AS locked_by, locked_at,
              released_at, released_by::text AS released_by, release_reason
         FROM ${S}.acc_tax_period_locks
        WHERE book_branch_id = ?::uuid AND released_at IS NULL
          AND period_from <= ?::date AND period_to >= ?::date`,
      [bookBranchId, to, from],
    );

    return result.rows;
  }

  /* the owner's tax period (months and the date a period starts), null when not configured */
  async taxPeriodSetting(): Promise<{
    months: number | null;
    start: string | null;
  }> {
    const result = await this.knex.raw<{
      rows: { months: number | null; start: string | null }[];
    }>(
      `SELECT tax_period_months::int AS months, tax_period_start_date::text AS start
         FROM ${S}.tax_settings WHERE id = 1`,
    );

    return result.rows[0] ?? { months: null, start: null };
  }

  /* the date of a purchase document or customs declaration (period lock check of a review) */
  async reviewedDocumentDate(
    type: 'invoice' | 'supplier_return' | 'customs_declaration',
    id: string,
  ): Promise<{ date: string; book_branch_id: string | null } | undefined> {
    const sql =
      type === 'invoice'
        ? `SELECT h.invoice_date::text AS date, je.book_branch_id::text AS book_branch_id
             FROM ${S}.pur_invoices h LEFT JOIN ${S}.acc_journal_entries je ON je.id = h.journal_entry_id
            WHERE h.id = ?::uuid`
        : type === 'supplier_return'
          ? `SELECT h.return_date::text AS date, je.book_branch_id::text AS book_branch_id
               FROM ${S}.pur_returns h LEFT JOIN ${S}.acc_journal_entries je ON je.id = h.tax_journal_entry_id
              WHERE h.id = ?::uuid`
          : `SELECT d.declaration_date::text AS date, d.book_branch_id::text AS book_branch_id
               FROM ${S}.acc_customs_declarations d WHERE d.id = ?::uuid`;
    const result = await this.knex.raw<{
      rows: { date: string; book_branch_id: string | null }[];
    }>(sql, [id]);

    return result.rows[0];
  }

  async enforceLocks(db: Db = this.knex): Promise<boolean> {
    const row = await db('tax_return_settings')
      .withSchema(S)
      .where({ id: 1 })
      .first<{ enforce_period_lock: boolean } | undefined>(
        'enforce_period_lock',
      );

    return row?.enforce_period_lock ?? true;
  }

  async setEnforceLocks(value: boolean, actor: string): Promise<void> {
    await this.knex('tax_return_settings')
      .withSchema(S)
      .where({ id: 1 })
      .update({
        enforce_period_lock: value,
        updated_by: actor,
        updated_at: this.knex.fn.now(),
      });
  }
}
