import {
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { UomConversionService } from '../../uom/uom-conversion.service';

import type {
  AvailableToPromiseQueryDto,
  CreateReservationDto,
  ListReservationsQueryDto,
} from './dto/inventory-wave.dto';
import type {
  AvailableToPromise,
  StockReservation,
} from './inventory-wave.types';

const APP_SCHEMA = 'app';

interface ItemHead {
  id: string;
  status: string;
  base_uom_id: string;
}

interface WarehouseHead {
  id: string;
  name: string;
  branch_id: string | null;
  is_system: boolean;
  archived_at: Date | null;
}

interface ReservationRow {
  id: string;
  item_id: string;
  warehouse_id: string;
  qty: string;
  consumed_qty: string;
  released_qty: string;
  source_type: string;
  source_ref_id: string | null;
  status: StockReservation['status'];
  notes: string | null;
  expires_at: Date | null;
  reserved_at: Date;
  reserved_by: string | null;
  closed_at: Date | null;
}

interface AtpRow {
  warehouse_id: string;
  warehouse_name: string | null;
  on_hand: string;
  reserved: string;
  transfer_reserved: string;
}

function toView(row: ReservationRow): StockReservation {
  return {
    ...row,
    remaining_qty: new Decimal(row.qty)
      .minus(row.consumed_qty)
      .minus(row.released_qty)
      .toFixed(4),
  };
}

/*
 * FR-INV-010 / BR-INV-15 — general stock reservation (for production
 * orders and any other document that must hold stock) and the
 * available-to-promise quantity:
 *
 *   available = on hand − active reservations − open transfer reservations
 *
 * The reservation is a hold: it does not move stock. The document that
 * uses the stock posts the real movement and then calls consume (the
 * held quantity is released as it is consumed). Quantities are stored in
 * the item base unit. An expired reservation (expires_at) stops counting
 * at once and is closed the next time the list / ATP is read.
 *
 * Not wired yet: other flows (POS sales, transfers) do not check the
 * reservations when they take stock; PRD must call reserve / consume
 * (see NOTES.md).
 */
@Injectable()
export class ReservationsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly uom: UomConversionService,
  ) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  async reserve(
    dto: CreateReservationDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<StockReservation> {
    const warehouse = await this.requireWarehouse(dto.warehouse_id, scope);

    if (warehouse.is_system || warehouse.archived_at) {
      throw new UnprocessableEntityException({
        code: 'WAREHOUSE_NOT_RESERVABLE',
        message: 'System and archived warehouses cannot hold reservations.',
      });
    }

    await this.expireDue();

    const expiresAt = dto.expires_at ? new Date(dto.expires_at) : null;

    if (expiresAt && expiresAt <= new Date()) {
      throw new UnprocessableEntityException({
        code: 'EXPIRY_IN_THE_PAST',
        message: 'expires_at must be in the future.',
      });
    }

    try {
      const id = await this.knex.transaction(async (trx) => {
        /* serialises with other reservations / movements of the item */
        const item = await trx('inv_items')
          .withSchema(APP_SCHEMA)
          .where({ id: dto.item_id })
          .forUpdate()
          .first<ItemHead | undefined>('id', 'status', 'base_uom_id');

        if (!item || item.status !== 'active') {
          throw new NotFoundException({
            code: 'ITEM_NOT_FOUND',
            message: 'Item not found or inactive.',
          });
        }

        const qty = await this.toBase(item, dto.qty, dto.uom_id);
        const atp = await this.atpIn(trx, item.id, warehouse.id);

        if (atp.available.lt(qty)) {
          throw new ConflictException({
            code: 'INSUFFICIENT_AVAILABLE_STOCK',
            message: 'The available-to-promise quantity is not enough.',
            requested_qty: qty.toFixed(4),
            available_qty: Decimal.max(atp.available, 0).toFixed(4),
          });
        }

        const rows = await trx('inv_stock_reservations')
          .withSchema(APP_SCHEMA)
          .insert({
            item_id: item.id,
            warehouse_id: warehouse.id,
            qty: qty.toFixed(4),
            source_type: dto.source_type.trim(),
            source_ref_id: dto.source_ref_id ?? null,
            notes: dto.notes?.trim() || null,
            expires_at: expiresAt,
            reserved_by: actorUserId,
          })
          .returning<{ id: string }[]>('id');

        return rows[0].id;
      });

      return this.get(id);
    } catch (error) {
      if (
        !(error instanceof HttpException) &&
        (error as { code?: unknown }).code === '23505'
      ) {
        throw new ConflictException({
          code: 'RESERVATION_ALREADY_EXISTS',
          message:
            'This document already holds a reservation of the item in the warehouse.',
        });
      }

      throw error;
    }
  }

  release(
    id: string,
    qty: number | undefined,
    scope: DataScope,
  ): Promise<StockReservation> {
    return this.settle(id, qty, scope, 'release');
  }

  consume(
    id: string,
    qty: number | undefined,
    scope: DataScope,
  ): Promise<StockReservation> {
    return this.settle(id, qty, scope, 'consume');
  }

  private async settle(
    id: string,
    qty: number | undefined,
    scope: DataScope,
    action: 'release' | 'consume',
  ): Promise<StockReservation> {
    await this.knex.transaction(async (trx) => {
      const row = await trx<ReservationRow>('inv_stock_reservations')
        .withSchema(APP_SCHEMA)
        .where({ id })
        .forUpdate()
        .first();

      if (!row) {
        throw this.notFound();
      }

      await this.requireWarehouse(row.warehouse_id, scope);

      if (row.status !== 'active') {
        throw new ConflictException({
          code: 'RESERVATION_NOT_ACTIVE',
          message: `The reservation is ${row.status}.`,
          status: row.status,
        });
      }

      const remaining = new Decimal(row.qty)
        .minus(row.consumed_qty)
        .minus(row.released_qty);
      const amount = qty === undefined ? remaining : new Decimal(qty);

      if (amount.gt(remaining)) {
        throw new UnprocessableEntityException({
          code: 'QTY_EXCEEDS_RESERVED',
          message: 'The quantity is more than what is still held.',
          remaining_qty: remaining.toFixed(4),
        });
      }

      const consumed = new Decimal(row.consumed_qty).plus(
        action === 'consume' ? amount : 0,
      );
      const released = new Decimal(row.released_qty).plus(
        action === 'release' ? amount : 0,
      );
      const done = remaining.minus(amount).isZero();

      await trx('inv_stock_reservations')
        .withSchema(APP_SCHEMA)
        .where({ id })
        .update({
          consumed_qty: consumed.toFixed(4),
          released_qty: released.toFixed(4),
          status: done ? (consumed.gt(0) ? 'consumed' : 'released') : 'active',
          closed_at: done ? new Date() : null,
        });
    });

    return this.get(id);
  }

  async get(id: string): Promise<StockReservation> {
    const row = await this.knex<ReservationRow>('inv_stock_reservations')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();

    if (!row) {
      throw this.notFound();
    }

    return toView(row);
  }

  async list(
    query: ListReservationsQueryDto,
    scope: DataScope,
  ): Promise<StockReservation[]> {
    await this.expireDue();

    const rows = await this.knex
      .from(`${APP_SCHEMA}.inv_stock_reservations as r`)
      .join(`${APP_SCHEMA}.warehouses as w`, 'w.id', 'r.warehouse_id')
      .modify((builder) => {
        if (!scope.all_branches) {
          void builder.whereIn('w.branch_id', scope.branch_ids);
        } else if (scope.excluded_branch_ids.length > 0) {
          void builder.where((inner) => {
            void inner
              .whereNull('w.branch_id')
              .orWhereNotIn('w.branch_id', scope.excluded_branch_ids);
          });
        }

        if (query.item_id) void builder.where('r.item_id', query.item_id);
        if (query.warehouse_id) {
          void builder.where('r.warehouse_id', query.warehouse_id);
        }
        if (query.status) void builder.where('r.status', query.status);
        if (query.source_type) {
          void builder.where('r.source_type', query.source_type);
        }
        if (query.source_ref_id) {
          void builder.where('r.source_ref_id', query.source_ref_id);
        }
      })
      .orderBy('r.reserved_at', 'desc')
      .limit(500)
      .select<ReservationRow[]>('r.*');

    return rows.map(toView);
  }

  /*
   * GET /inventory/available-to-promise
   */
  async availableToPromise(
    query: AvailableToPromiseQueryDto,
    scope: DataScope,
  ): Promise<AvailableToPromise[]> {
    await this.expireDue();

    const rows = await this.knex
      .from(`${APP_SCHEMA}.warehouses as w`)
      .where('w.is_system', false)
      .whereNull('w.archived_at')
      .modify((builder) => {
        if (query.warehouse_id) {
          void builder.where('w.id', query.warehouse_id);
        }

        if (!scope.all_branches) {
          void builder.whereIn('w.branch_id', scope.branch_ids);
        } else if (scope.excluded_branch_ids.length > 0) {
          void builder.where((inner) => {
            void inner
              .whereNull('w.branch_id')
              .orWhereNotIn('w.branch_id', scope.excluded_branch_ids);
          });
        }
      })
      .select<AtpRow[]>(
        'w.id as warehouse_id',
        'w.name as warehouse_name',
        this.knex.raw(
          `COALESCE((SELECT SUM(m.qty_signed) FROM ${APP_SCHEMA}.inv_stock_movements m
                      WHERE m.warehouse_id = w.id AND m.item_id = ?), 0)::text AS on_hand`,
          [query.item_id],
        ),
        this.knex.raw(
          `COALESCE((SELECT SUM(r.qty - r.consumed_qty - r.released_qty)
                       FROM ${APP_SCHEMA}.inv_stock_reservations r
                      WHERE r.warehouse_id = w.id AND r.item_id = ?
                        AND r.status = 'active'
                        AND (r.expires_at IS NULL OR r.expires_at > now())), 0)::text AS reserved`,
          [query.item_id],
        ),
        this.knex.raw(
          `COALESCE((SELECT SUM(l.reserved_qty)
                       FROM ${APP_SCHEMA}.trf_transfer_lines l
                       JOIN ${APP_SCHEMA}.trf_transfers t ON t.id = l.transfer_id
                      WHERE t.source_warehouse_id = w.id AND l.item_id = ?
                        AND t.status IN ('pending_approval', 'approved')), 0)::text AS transfer_reserved`,
          [query.item_id],
        ),
      )
      .orderBy('w.name', 'asc');

    return rows
      .filter(
        (row) =>
          query.warehouse_id ||
          !new Decimal(row.on_hand).isZero() ||
          !new Decimal(row.reserved).isZero(),
      )
      .map((row) => ({
        item_id: query.item_id,
        warehouse_id: row.warehouse_id,
        warehouse_name: row.warehouse_name,
        on_hand_qty: new Decimal(row.on_hand).toFixed(4),
        reserved_qty: new Decimal(row.reserved).toFixed(4),
        transfer_reserved_qty: new Decimal(row.transfer_reserved).toFixed(4),
        available_qty: new Decimal(row.on_hand)
          .minus(row.reserved)
          .minus(row.transfer_reserved)
          .toFixed(4),
      }));
  }

  /*
   * Reservations whose expires_at passed: closed, the rest released.
   */
  async expireDue(): Promise<void> {
    await this.knex.raw(`
      UPDATE ${APP_SCHEMA}.inv_stock_reservations
         SET status = 'expired',
             released_qty = qty - consumed_qty,
             closed_at = now()
       WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= now()
    `);
  }

  private async atpIn(
    trx: Knex.Transaction,
    itemId: string,
    warehouseId: string,
  ): Promise<{ available: Decimal }> {
    const result: { rows: { available: string }[] } = await trx.raw(
      `
      SELECT (
        COALESCE((SELECT SUM(qty_signed) FROM ${APP_SCHEMA}.inv_stock_movements
                   WHERE warehouse_id = ? AND item_id = ?), 0)
        - COALESCE((SELECT SUM(qty - consumed_qty - released_qty)
                      FROM ${APP_SCHEMA}.inv_stock_reservations
                     WHERE warehouse_id = ? AND item_id = ? AND status = 'active'
                       AND (expires_at IS NULL OR expires_at > now())), 0)
        - COALESCE((SELECT SUM(l.reserved_qty)
                      FROM ${APP_SCHEMA}.trf_transfer_lines l
                      JOIN ${APP_SCHEMA}.trf_transfers t ON t.id = l.transfer_id
                     WHERE t.source_warehouse_id = ? AND l.item_id = ?
                       AND t.status IN ('pending_approval', 'approved')), 0)
      )::text AS available
      `,
      [warehouseId, itemId, warehouseId, itemId, warehouseId, itemId],
    );

    return { available: new Decimal(result.rows[0]?.available ?? 0) };
  }

  private async toBase(
    item: ItemHead,
    qty: number,
    uomId: string | undefined,
  ): Promise<Decimal> {
    if (!uomId || uomId === item.base_uom_id) {
      return new Decimal(qty);
    }

    try {
      const converted = await this.uom.convert({
        item_id: item.id,
        from_unit_id: uomId,
        to_unit_id: item.base_uom_id,
        qty,
      });

      return new Decimal(converted.qty_converted).toDecimalPlaces(
        4,
        Decimal.ROUND_HALF_UP,
      );
    } catch (error) {
      if (error instanceof HttpException) {
        throw new UnprocessableEntityException({
          code: 'INCOMPATIBLE_UOM',
          message: 'The unit cannot be converted to the item base unit.',
        });
      }

      throw error;
    }
  }

  private async requireWarehouse(
    id: string,
    scope: DataScope,
  ): Promise<WarehouseHead> {
    const row = await this.knex('warehouses')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first<WarehouseHead | undefined>(
        'id',
        'name',
        'branch_id',
        'is_system',
        'archived_at',
      );

    if (!row) {
      throw new NotFoundException({
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'Warehouse not found',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'RESERVATION_NOT_FOUND',
      message: 'Reservation not found.',
    });
  }
}
