import {
  BadRequestException,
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
import { UomConversionService } from '../../uom/uom-conversion.service';

import { CreateStockMovementDto } from './dto/create-stock-movement.dto';
import { ListStockBalancesQueryDto } from './dto/list-stock-balances-query.dto';
import { ListStockMovementsQueryDto } from './dto/list-stock-movements-query.dto';

import { StockMovementsRepository } from './stock-movements.repository';

import type {
  CreateStockMovementRecord,
  ItemBalanceResult,
  StockBalanceListResult,
  StockMovement,
  StockMovementListResult,
  StockMovementType,
} from './stock-movements.types';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/*
 * Default source_type for movements entered manually through the API
 * (source_type is NOT NULL in the SRS DDL).
 */
const MANUAL_SOURCE_TYPE = 'manual';
const REVERSAL_SOURCE_TYPE = 'reversal';

/*
 * UOM conversion errors that mean "this unit cannot be used for
 * this item" → FR-INV-005 422 INCOMPATIBLE_UOM.
 */
const INCOMPATIBLE_UOM_CODES = new Set([
  'CONVERSION_PATH_NOT_FOUND',
  'DENSITY_NOT_APPLICABLE',
  'DENSITY_NOT_DEFINED',
]);

function hasPostgresCode(error: unknown, code: string): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }

  return (error as { code?: unknown }).code === code;
}

function getErrorCode(error: HttpException): string | undefined {
  const response = error.getResponse();

  if (typeof response === 'object' && response !== null && 'code' in response) {
    const code = (response as { code?: unknown }).code;

    return typeof code === 'string' ? code : undefined;
  }

  return undefined;
}

/*
 * Prepared (validated + normalized) movement, before the transaction.
 */
interface PreparedMovement {
  item_id: string;
  warehouse_id: string;
  movement_type: StockMovementType;
  qty_entered: string;
  uom_entered_id: string;
  qty_signed: string;
  reversed_movement_id: string | null;
  source_type: string;
  source_ref_id: string | null;
}

@Injectable()
export class StockMovementsService {
  constructor(
    private readonly stockMovementsRepository: StockMovementsRepository,
    private readonly uomConversionService: UomConversionService,
  ) {}

  /*
   * FR-INV-001 / FR-INV-005 / BR-INV-02 / BR-INV-16 / FR-WHS-012
   */
  async createMovement(
    dto: CreateStockMovementDto,
    idempotencyKey: string | undefined,
    actorUserId: string,
    scope: DataScope,
  ): Promise<StockMovement> {
    const clientGeneratedId = this.validateIdempotencyKey(idempotencyKey);

    /*
     * Same Idempotency-Key again → same movement, nothing new created.
     */
    const existing =
      await this.stockMovementsRepository.findByClientGeneratedId(
        clientGeneratedId,
      );

    if (existing) {
      assertBranchInScope(scope, existing.branch_id);

      return existing;
    }

    const prepared =
      dto.reversed_movement_id !== undefined
        ? await this.prepareReversal(dto, dto.reversed_movement_id)
        : await this.prepareNormalMovement(dto);

    try {
      return await this.stockMovementsRepository.transaction((trx) =>
        this.postMovement(trx, prepared, clientGeneratedId, actorUserId, scope),
      );
    } catch (error) {
      if (hasPostgresCode(error, '23505')) {
        const constraint = (error as { constraint?: unknown }).constraint;

        /*
         * Two requests with the same Idempotency-Key at the same time.
         */
        if (constraint === 'uq_inv_stock_movements_client_gen') {
          const created =
            await this.stockMovementsRepository.findByClientGeneratedId(
              clientGeneratedId,
            );

          if (created) {
            assertBranchInScope(scope, created.branch_id);

            return created;
          }
        }

        if (constraint === 'uq_inv_stock_movements_source_ref') {
          throw this.duplicateSourceReference();
        }

        if (constraint === 'uq_inv_stock_movements_reversed') {
          throw this.alreadyReversed();
        }
      }

      throw error;
    }
  }

  async getMovements(
    query: ListStockMovementsQueryDto,
    scope: DataScope,
  ): Promise<StockMovementListResult> {
    /*
     * FR-SEC-023 — explicit branch filter outside the scope → 403.
     */
    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const filters = {
      item_id: query.item_id,
      warehouse_id: query.warehouse_id,
      branch_id: query.branch_id,
      movement_type: query.movement_type,
      from: query.from,
      to: query.to,
      scope,
      limit,
      offset: (page - 1) * limit,
    };

    const [items, total] = await Promise.all([
      this.stockMovementsRepository.findMovements(filters),
      this.stockMovementsRepository.countMovements(filters),
    ]);

    return { items, total, page, limit };
  }

  /*
   * FR-INV-002 — GET /inventory/balances
   */
  async getBalances(
    query: ListStockBalancesQueryDto,
    scope: DataScope,
  ): Promise<StockBalanceListResult> {
    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const filters = {
      item_id: query.item_id,
      branch_id: query.branch_id,
      warehouse_id: query.warehouse_id,
      scope,
      limit,
      offset: (page - 1) * limit,
    };

    const [items, total] = await Promise.all([
      this.stockMovementsRepository.findBalances(filters),
      this.stockMovementsRepository.countBalances(filters),
    ]);

    return { items, total, page, limit };
  }

  /*
   * FR-INV-002 — GET /inventory/items/:id/balance
   */
  /*
   * The total covers only the warehouses visible in the user's scope.
   */
  async getItemBalance(
    itemId: string,
    scope: DataScope,
  ): Promise<ItemBalanceResult> {
    const item =
      await this.stockMovementsRepository.findItemForMovement(itemId);

    if (!item) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    const warehouses =
      await this.stockMovementsRepository.findItemWarehouseBalances(
        itemId,
        scope,
      );

    const total = warehouses.reduce(
      (sum, row) => sum.plus(row.qty_on_hand),
      new Decimal(0),
    );

    return {
      item_id: item.id,
      base_uom_id: item.base_uom_id,
      qty_on_hand: total.toFixed(4),
      warehouses,
    };
  }

  private validateIdempotencyKey(key: string | undefined): string {
    if (!key || !UUID_PATTERN.test(key)) {
      throw new BadRequestException([
        'Idempotency-Key header is required and must be a UUID.',
      ]);
    }

    return key.toLowerCase();
  }

  private async prepareNormalMovement(
    dto: CreateStockMovementDto,
  ): Promise<PreparedMovement> {
    /*
     * ValidationPipe already guarantees these for a non-reversal.
     */
    const itemId = dto.item_id as string;
    const warehouseId = dto.warehouse_id as string;
    const movementType = dto.movement_type as StockMovementType;
    const uomId = dto.uom_id as string;
    const qty = new Decimal(dto.qty as number);

    if (qty.isZero()) {
      throw new UnprocessableEntityException({
        code: 'ZERO_QUANTITY_MOVEMENT',
        message: 'Movement quantity cannot be zero.',
      });
    }

    /*
     * receive / issue / waste: positive quantity, sign from the type.
     * adjustment: the sign is sent by the user.
     */
    if (movementType !== 'adjustment' && qty.isNegative()) {
      throw new BadRequestException([
        'qty must be greater than 0 for receive, issue and waste movements.',
      ]);
    }

    const item =
      await this.stockMovementsRepository.findItemForMovement(itemId);

    if (!item || item.status !== 'active') {
      throw this.itemNotFoundOrInactive();
    }

    /*
     * FR-INV-005 — normalize to the item base unit via UOM.
     */
    const baseQty = await this.convertToBase(
      itemId,
      uomId,
      item.base_uom_id,
      qty.abs(),
    );

    const signedQty =
      movementType === 'receive'
        ? baseQty
        : movementType === 'adjustment'
          ? qty.isNegative()
            ? baseQty.negated()
            : baseQty
          : baseQty.negated();

    return {
      item_id: itemId,
      warehouse_id: warehouseId,
      movement_type: movementType,
      qty_entered: qty.toFixed(4),
      uom_entered_id: uomId,
      qty_signed: signedQty.toFixed(4),
      reversed_movement_id: null,
      source_type: dto.source_type ?? MANUAL_SOURCE_TYPE,
      source_ref_id: dto.source_ref_id ?? null,
    };
  }

  /*
   * BR-INV-02 — a new movement pointing to the original, with the
   * opposite signed quantity. The original is never changed.
   */
  private async prepareReversal(
    dto: CreateStockMovementDto,
    reversedMovementId: string,
  ): Promise<PreparedMovement> {
    const notAllowed = (
      [
        'item_id',
        'warehouse_id',
        'movement_type',
        'qty',
        'uom_id',
        'source_type',
        'source_ref_id',
      ] as const
    ).filter((field) => dto[field] !== undefined);

    if (notAllowed.length > 0) {
      throw new BadRequestException(
        notAllowed.map(
          (field) => `${field} must not be sent with reversed_movement_id`,
        ),
      );
    }

    const original =
      await this.stockMovementsRepository.findById(reversedMovementId);

    if (!original) {
      throw new NotFoundException({
        code: 'MOVEMENT_NOT_FOUND',
        message: 'Stock movement was not found.',
      });
    }

    return {
      item_id: original.item_id,
      warehouse_id: original.warehouse_id,
      movement_type: original.movement_type,
      qty_entered: new Decimal(original.qty_entered).toFixed(4),
      uom_entered_id: original.uom_entered_id,
      qty_signed: new Decimal(original.qty_signed).negated().toFixed(4),
      reversed_movement_id: original.id,
      source_type: REVERSAL_SOURCE_TYPE,
      source_ref_id: null,
    };
  }

  private async postMovement(
    trx: Knex.Transaction,
    prepared: PreparedMovement,
    clientGeneratedId: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<StockMovement> {
    /*
     * Lock the item row: concurrent movements on the same item are
     * applied one after the other (FR-INV-001, no lost update).
     */
    const item = await this.stockMovementsRepository.lockItem(
      trx,
      prepared.item_id,
    );

    if (!item || item.status !== 'active') {
      throw this.itemNotFoundOrInactive();
    }

    const warehouse = await this.stockMovementsRepository.findWarehouse(
      trx,
      prepared.warehouse_id,
    );

    if (!warehouse) {
      throw new NotFoundException({
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'Warehouse not found',
      });
    }

    /*
     * FR-SEC-023 — movements only on warehouses of the user's branches.
     * The parent warehouse (no branch) requires tenant scope.
     */
    assertBranchInScope(scope, warehouse.branch_id);

    /*
     * FR-WHS-012 / BR-WHS-16 — no movements on a frozen warehouse.
     * (Count adjustments are FR-INV-007, not part of this phase.)
     */
    if (warehouse.status === 'frozen') {
      throw new ConflictException({
        code: 'WAREHOUSE_FROZEN',
        message: 'Warehouse is frozen. Movements are not allowed.',
      });
    }

    if (prepared.reversed_movement_id) {
      const reversal = await this.stockMovementsRepository.findReversalOf(
        trx,
        prepared.reversed_movement_id,
      );

      if (reversal) {
        throw this.alreadyReversed();
      }
    }

    /*
     * FR-INV-001 — 409 DUPLICATE_SOURCE_REFERENCE.
     */
    if (prepared.movement_type === 'issue' && prepared.source_ref_id) {
      const duplicate =
        await this.stockMovementsRepository.findIssueBySourceRef(
          trx,
          prepared.source_type,
          prepared.source_ref_id,
        );

      if (duplicate) {
        throw this.duplicateSourceReference();
      }
    }

    /*
     * BR-INV-16 — the balance can never become negative.
     */
    const signed = new Decimal(prepared.qty_signed);

    if (signed.isNegative()) {
      const balance = new Decimal(
        await this.stockMovementsRepository.sumItemWarehouse(
          trx,
          prepared.item_id,
          prepared.warehouse_id,
        ),
      );

      if (balance.plus(signed).isNegative()) {
        throw new ConflictException({
          code: 'INSUFFICIENT_STOCK',
          message: 'Insufficient stock for this movement.',
          qty_on_hand: balance.toFixed(4),
          qty_requested: signed.abs().toFixed(4),
        });
      }
    }

    const record: CreateStockMovementRecord = {
      branch_id: warehouse.branch_id,
      warehouse_id: warehouse.id,
      item_id: prepared.item_id,
      movement_type: prepared.movement_type,
      qty_entered: prepared.qty_entered,
      uom_entered_id: prepared.uom_entered_id,
      qty_signed: prepared.qty_signed,
      reversed_movement_id: prepared.reversed_movement_id,
      source_type: prepared.source_type,
      source_ref_id: prepared.source_ref_id,
      client_generated_id: clientGeneratedId,
      created_by: actorUserId,
    };

    return this.stockMovementsRepository.insert(trx, record);
  }

  private async convertToBase(
    itemId: string,
    fromUnitId: string,
    baseUnitId: string,
    qty: Decimal,
  ): Promise<Decimal> {
    let converted: number;

    try {
      const result = await this.uomConversionService.convert({
        item_id: itemId,
        from_unit_id: fromUnitId,
        to_unit_id: baseUnitId,
        qty: qty.toNumber(),
      });

      converted = result.qty_converted;
    } catch (error) {
      if (error instanceof HttpException) {
        const code = getErrorCode(error);

        if (code && INCOMPATIBLE_UOM_CODES.has(code)) {
          throw new UnprocessableEntityException({
            code: 'INCOMPATIBLE_UOM',
            message: 'The unit cannot be converted to the item base unit.',
          });
        }
      }

      throw error;
    }

    const baseQty = new Decimal(converted).toDecimalPlaces(
      4,
      Decimal.ROUND_HALF_UP,
    );

    /*
     * FR-INV-005 — zero/negative conversion result is never posted.
     */
    if (!baseQty.isPositive() || baseQty.isZero()) {
      throw new UnprocessableEntityException({
        code: 'INVALID_CONVERSION_FACTOR',
        message: 'Conversion produced an invalid quantity.',
      });
    }

    return baseQty;
  }

  private itemNotFoundOrInactive(): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'ITEM_NOT_FOUND_OR_INACTIVE',
      message: 'Inventory item was not found or is not active.',
    });
  }

  private duplicateSourceReference(): ConflictException {
    return new ConflictException({
      code: 'DUPLICATE_SOURCE_REFERENCE',
      message: 'A movement with the same source reference already exists.',
    });
  }

  private alreadyReversed(): ConflictException {
    return new ConflictException({
      code: 'MOVEMENT_ALREADY_REVERSED',
      message: 'This movement has already been reversed.',
    });
  }
}
