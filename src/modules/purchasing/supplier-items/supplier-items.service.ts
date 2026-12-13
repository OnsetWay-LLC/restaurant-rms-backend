import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  CreateSupplierContactDto,
  CreateSupplierItemDto,
  PriceLookupQueryDto,
  UpdateSupplierItemDto,
} from './dto/supplier-item.dto';

const APP = 'app';

export interface SupplierItemRow {
  id: string;
  supplier_id: string;
  item_id: string;
  uom_id: string;
  supplier_item_code: string | null;
  agreed_price: string | null;
  currency_code: string | null;
  tax_group_code: string | null;
  min_order_qty: string;
  lead_time_days: number | null;
  is_preferred: boolean;
  valid_from: string | null;
  valid_to: string | null;
  is_active: boolean;
  notes: string | null;
}

export interface SupplierContactRow {
  id: string;
  supplier_id: string;
  name: string;
  job_title: string | null;
  phone: string | null;
  email: string | null;
  is_primary: boolean;
  created_at: Date;
  created_by: string | null;
}

export interface AgreedPrice {
  supplier_item_id: string;
  agreed_price: string | null;
  tax_group_code: string | null;
  min_order_qty: string;
  lead_time_days: number | null;
  below_min_order_qty: boolean;
  /* FR-PUR-002: the agreement ended before the date asked (needs a confirmation) */
  expired: boolean;
  valid_from: string | null;
  valid_to: string | null;
}

export interface ExpiringAgreement {
  id: string;
  supplier_id: string;
  supplier_name: string;
  item_id: string;
  item_name: string | null;
  uom_id: string;
  agreed_price: string | null;
  valid_to: string;
  days_left: number;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23505'
  );
}

function isForeignKeyViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23503'
  );
}

/*
 * FR-PUR-002 — what each supplier sells and at which agreed price.
 *  - BR-PUR-01: a purchase order line without a price takes the agreed
 *    price (and tax group) of the supplier for that item and unit.
 *  - MOQ is checked when the order is submitted.
 */
@Injectable()
export class SupplierItemsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* B31: one row shape everywhere (list, create, update, by-item) */
  private joined() {
    return this.db()('pur_supplier_items as si')
      .withSchema(APP)
      .leftJoin('inv_items as i', 'i.id', 'si.item_id')
      .leftJoin('uom_units as u', 'u.id', 'si.uom_id')
      .select('si.*', 'i.name as item_name', 'u.code as uom_code');
  }

  private async view(id: string): Promise<SupplierItemRow> {
    return (await this.joined().where('si.id', id).first()) as never;
  }

  async list(
    supplierId: string,
    includeInactive = false,
  ): Promise<
    (SupplierItemRow & { item_name: string | null; uom_code: string | null })[]
  > {
    const query = this.joined()
      .where('si.supplier_id', supplierId)
      .orderBy('i.name', 'asc');

    if (!includeInactive) query.andWhere('si.is_active', true);

    return (await query) as never;
  }

  async create(
    supplierId: string,
    dto: CreateSupplierItemDto,
    actorUserId: string,
  ): Promise<SupplierItemRow> {
    const row = await this.createRow(supplierId, dto, actorUserId);

    return this.view(row.id);
  }

  async update(
    supplierId: string,
    id: string,
    dto: UpdateSupplierItemDto,
    actorUserId: string,
  ): Promise<SupplierItemRow> {
    const row = await this.updateRow(supplierId, id, dto, actorUserId);

    return this.view(row.id);
  }

  private async createRow(
    supplierId: string,
    dto: CreateSupplierItemDto,
    actorUserId: string,
  ): Promise<SupplierItemRow> {
    await this.requireSupplier(supplierId);
    this.assertDates(dto.valid_from, dto.valid_to);

    try {
      return await this.db().transaction(async (trx) => {
        await this.assertNoOverlap(
          trx,
          supplierId,
          dto.item_id,
          dto.uom_id,
          dto.valid_from ?? null,
          dto.valid_to ?? null,
        );

        if (dto.is_preferred) await this.clearPreferred(trx, dto.item_id);

        const [row] = await trx('pur_supplier_items')
          .withSchema(APP)
          .insert({
            supplier_id: supplierId,
            item_id: dto.item_id,
            uom_id: dto.uom_id,
            supplier_item_code: dto.supplier_item_code?.trim() || null,
            agreed_price: dto.agreed_price ?? null,
            currency_code: dto.currency_code?.toUpperCase() ?? null,
            tax_group_code: dto.tax_group_code?.trim().toUpperCase() || null,
            min_order_qty: dto.min_order_qty ?? 0,
            lead_time_days: dto.lead_time_days ?? null,
            is_preferred: dto.is_preferred ?? false,
            valid_from: dto.valid_from ?? null,
            valid_to: dto.valid_to ?? null,
            notes: dto.notes?.trim() || null,
            created_by: actorUserId,
          })
          .returning<SupplierItemRow[]>('*');

        return row;
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  private async updateRow(
    supplierId: string,
    id: string,
    dto: UpdateSupplierItemDto,
    actorUserId: string,
  ): Promise<SupplierItemRow> {
    const current = await this.db()<SupplierItemRow>('pur_supplier_items')
      .withSchema(APP)
      .where({ id, supplier_id: supplierId })
      .first();

    if (!current) {
      throw new NotFoundException({
        code: 'SUPPLIER_ITEM_NOT_FOUND',
        message: 'Supplier item not found.',
      });
    }

    this.assertDates(
      dto.valid_from !== undefined ? dto.valid_from : current.valid_from,
      dto.valid_to !== undefined ? dto.valid_to : current.valid_to,
    );

    const data: Record<string, unknown> = {};

    for (const key of [
      'supplier_item_code',
      'agreed_price',
      'min_order_qty',
      'lead_time_days',
      'is_preferred',
      'valid_from',
      'valid_to',
      'is_active',
      'notes',
    ] as const) {
      if (dto[key] !== undefined) data[key] = dto[key];
    }

    if (dto.tax_group_code !== undefined) {
      data.tax_group_code = dto.tax_group_code
        ? dto.tax_group_code.trim().toUpperCase()
        : null;
    }

    try {
      return await this.db().transaction(async (trx) => {
        const active = dto.is_active ?? current.is_active;

        if (active) {
          await this.assertNoOverlap(
            trx,
            supplierId,
            current.item_id,
            current.uom_id,
            dto.valid_from !== undefined ? dto.valid_from : current.valid_from,
            dto.valid_to !== undefined ? dto.valid_to : current.valid_to,
            id,
          );
        }

        if (dto.is_preferred) {
          await this.clearPreferred(trx, current.item_id);
        }

        const [row] = await trx('pur_supplier_items')
          .withSchema(APP)
          .where({ id })
          .update({ ...data, updated_at: new Date(), updated_by: actorUserId })
          .returning<SupplierItemRow[]>('*');

        return row;
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /* an item that was already used is deactivated, never erased */
  async remove(supplierId: string, id: string): Promise<{ deactivated: true }> {
    const count = await this.db()('pur_supplier_items')
      .withSchema(APP)
      .where({ id, supplier_id: supplierId })
      .update({ is_active: false, updated_at: new Date() });

    if (!count) {
      throw new NotFoundException({
        code: 'SUPPLIER_ITEM_NOT_FOUND',
        message: 'Supplier item not found.',
      });
    }

    return { deactivated: true };
  }

  /* ------------------------------ lookup -------------------------- */

  async lookup(query: PriceLookupQueryDto): Promise<AgreedPrice | null> {
    return this.resolve(
      this.db(),
      query.supplier_id,
      query.item_id,
      query.uom_id,
      query.date,
      query.qty,
    );
  }

  /*
   * The valid agreed price of (supplier, item, uom) on a date. Returns
   * null when the supplier has no agreement for the item.
   */
  async resolve(
    db: Knex | Knex.Transaction,
    supplierId: string,
    itemId: string,
    uomId: string,
    date?: string,
    qty?: number | string,
  ): Promise<AgreedPrice | null> {
    const on = date ?? new Date().toISOString().slice(0, 10);
    const key = {
      supplier_id: supplierId,
      item_id: itemId,
      uom_id: uomId,
      is_active: true,
    };
    let row = await db<SupplierItemRow>('pur_supplier_items')
      .withSchema(APP)
      .where(key)
      .andWhere((builder) => {
        void builder.whereNull('valid_from').orWhere('valid_from', '<=', on);
      })
      .andWhere((builder) => {
        void builder.whereNull('valid_to').orWhere('valid_to', '>=', on);
      })
      .orderByRaw('valid_from DESC NULLS LAST')
      .first<SupplierItemRow | undefined>();
    let expired = false;

    if (!row) {
      /* FR-PUR-002: the latest agreement that already ended */
      row = await db<SupplierItemRow>('pur_supplier_items')
        .withSchema(APP)
        .where(key)
        .andWhere('valid_to', '<', on)
        .orderBy('valid_to', 'desc')
        .first<SupplierItemRow | undefined>();
      expired = Boolean(row);
    }

    if (!row) return null;

    return {
      supplier_item_id: row.id,
      agreed_price: row.agreed_price,
      tax_group_code: row.tax_group_code,
      min_order_qty: row.min_order_qty,
      lead_time_days: row.lead_time_days,
      below_min_order_qty:
        qty !== undefined && new Decimal(qty).lt(row.min_order_qty),
      expired,
      valid_from: row.valid_from,
      valid_to: row.valid_to,
    };
  }

  /*
   * FR-PUR-002 — agreements that end within `days` days (alert list).
   */
  async expiring(days: number): Promise<ExpiringAgreement[]> {
    const result = await this.db().raw<{ rows: ExpiringAgreement[] }>(
      `SELECT si.id, si.supplier_id, s.name AS supplier_name, si.item_id,
              i.name AS item_name, si.uom_id, si.agreed_price::text AS agreed_price,
              si.valid_to::text AS valid_to,
              (si.valid_to - CURRENT_DATE)::int AS days_left
         FROM ${APP}.pur_supplier_items si
         JOIN ${APP}.pur_suppliers s ON s.id = si.supplier_id
         LEFT JOIN ${APP}.inv_items i ON i.id = si.item_id
        WHERE si.is_active
          AND si.valid_to IS NOT NULL
          AND si.valid_to >= CURRENT_DATE
          AND si.valid_to <= CURRENT_DATE + ?::int
        ORDER BY si.valid_to ASC, s.name ASC`,
      [days],
    );

    return result.rows;
  }

  /* preferred supplier of an item (used to suggest the supplier) */
  async preferredFor(itemId: string): Promise<SupplierItemRow[]> {
    return (await this.joined()
      .where({ 'si.item_id': itemId, 'si.is_active': true })
      .orderBy([
        { column: 'si.is_preferred', order: 'desc' },
        { column: 'si.agreed_price', order: 'asc' },
      ])) as never;
  }

  /* ------------------------------ contacts ------------------------ */

  async listContacts(supplierId: string) {
    return this.db()('pur_supplier_contacts')
      .withSchema(APP)
      .where({ supplier_id: supplierId })
      .orderBy([
        { column: 'is_primary', order: 'desc' },
        { column: 'name', order: 'asc' },
      ]);
  }

  async createContact(
    supplierId: string,
    dto: CreateSupplierContactDto,
    actorUserId: string,
  ) {
    await this.requireSupplier(supplierId);

    return this.db().transaction<SupplierContactRow>(async (trx) => {
      if (dto.is_primary) {
        await trx('pur_supplier_contacts')
          .withSchema(APP)
          .where({ supplier_id: supplierId })
          .update({ is_primary: false });
      }

      const [row] = await trx('pur_supplier_contacts')
        .withSchema(APP)
        .insert({
          supplier_id: supplierId,
          name: dto.name.trim(),
          job_title: dto.job_title?.trim() || null,
          phone: dto.phone?.trim() || null,
          email: dto.email?.trim().toLowerCase() || null,
          is_primary: dto.is_primary ?? false,
          created_by: actorUserId,
        })
        .returning<SupplierContactRow[]>('*');

      return row;
    });
  }

  async deleteContact(supplierId: string, id: string) {
    const count = await this.db()('pur_supplier_contacts')
      .withSchema(APP)
      .where({ id, supplier_id: supplierId })
      .delete();

    if (!count) {
      throw new NotFoundException({
        code: 'SUPPLIER_CONTACT_NOT_FOUND',
        message: 'Contact not found.',
      });
    }

    return { deleted: true };
  }

  /* ------------------------------ helpers ------------------------- */

  private async clearPreferred(
    db: Knex | Knex.Transaction,
    itemId: string,
  ): Promise<void> {
    await db('pur_supplier_items')
      .withSchema(APP)
      .where({ item_id: itemId, is_preferred: true })
      .update({ is_preferred: false });
  }

  /*
   * FR-PUR-002 — two active agreements of the same (supplier, item, unit)
   * may not cover the same day. A lock per key keeps two requests from
   * both passing the check.
   */
  private async assertNoOverlap(
    trx: Knex.Transaction,
    supplierId: string,
    itemId: string,
    uomId: string,
    from: string | null,
    to: string | null,
    excludeId?: string,
  ): Promise<void> {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
      `pur_si:${supplierId}:${itemId}:${uomId}`,
    ]);

    const result = await trx.raw<{
      rows: {
        id: string;
        valid_from: string | null;
        valid_to: string | null;
      }[];
    }>(
      `SELECT id, valid_from::text AS valid_from, valid_to::text AS valid_to
         FROM ${APP}.pur_supplier_items
        WHERE supplier_id = ? AND item_id = ? AND uom_id = ? AND is_active
          AND (?::uuid IS NULL OR id <> ?::uuid)
          AND COALESCE(valid_from, DATE '0001-01-01') <= COALESCE(?::date, DATE '9999-12-31')
          AND COALESCE(valid_to, DATE '9999-12-31') >= COALESCE(?::date, DATE '0001-01-01')
        LIMIT 1`,
      [
        supplierId,
        itemId,
        uomId,
        excludeId ?? null,
        excludeId ?? null,
        to,
        from,
      ],
    );
    const hit = result.rows[0];

    if (hit) {
      throw new ConflictException({
        code: 'SUPPLIER_ITEM_OVERLAP',
        message:
          'This supplier already has an active price for the item and unit in an overlapping period.',
        conflicting_id: hit.id,
        valid_from: hit.valid_from,
        valid_to: hit.valid_to,
      });
    }
  }

  private async requireSupplier(supplierId: string): Promise<void> {
    const row = await this.db()('pur_suppliers')
      .withSchema(APP)
      .select('id')
      .where({ id: supplierId })
      .first<{ id: string } | undefined>();

    if (!row) {
      throw new NotFoundException({
        code: 'SUPPLIER_NOT_FOUND',
        message: 'Supplier not found.',
      });
    }
  }

  private assertDates(
    from: string | null | undefined,
    to: string | null | undefined,
  ): void {
    if (from && to && to < from) {
      throw new UnprocessableEntityException({
        code: 'INVALID_VALIDITY_PERIOD',
        message: 'valid_to cannot be before valid_from.',
      });
    }
  }

  private mapError(error: unknown): Error {
    if (isUniqueViolation(error)) {
      return new ConflictException({
        code: 'SUPPLIER_ITEM_EXISTS',
        message:
          'This supplier already has an active price for the item and unit.',
      });
    }

    if (isForeignKeyViolation(error)) {
      return new UnprocessableEntityException({
        code: 'INVALID_REFERENCE',
        message: 'The item or unit does not exist.',
      });
    }

    return error as Error;
  }
}
