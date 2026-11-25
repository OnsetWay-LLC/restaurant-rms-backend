import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { randomUUID } from 'node:crypto';

import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import type { AuthorizationAssignment } from '../../../auth/authorization/authorization.types';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { InventoryPostingService } from '../../accounting/inventory-posting/inventory-posting.service';
import { UomConversionService } from '../../uom/uom-conversion.service';

import { daysBetween, fetchRestaurantToday } from '../batches/batch-status';
import { ReorderService } from '../reorder/reorder.service';
import {
  assertWarehouseRules,
  warehouseAllowsNegative,
} from '../inventory-wave/warehouse-rules';

import { CreateStockMovementDto } from './dto/create-stock-movement.dto';
import { ListStockBalancesQueryDto } from './dto/list-stock-balances-query.dto';
import { ListStockMovementsQueryDto } from './dto/list-stock-movements-query.dto';

import { MovementVoucherService } from './movement-voucher.service';
import { StockMovementsRepository } from './stock-movements.repository';
import { SupplyLinksPolicyService } from '../warehouse-supply-links/supply-links-policy.service';

import type {
  BatchRemainingRow,
  CreateStockMovementRecord,
  ItemBalanceResult,
  ItemStockWarehouse,
  ItemValuationResult,
  LocationFilter,
  LockedItemRow,
  MovementAllocation,
  MovementBatchRow,
  MovementPostingResult,
  MovementWarehouseRow,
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
 * Internal documents (counts, transfers) check the user's data scope
 * themselves before posting.
 */
const FULL_SCOPE: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};

const OVERRIDE_FEFO_PERMISSION = 'inv.movement.override_fefo';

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
 * New batch to create with a positive movement (FR-INV-003).
 */
interface NewBatchInput {
  batch_no: string;
  expiry_date: string;
  supplier_batch_ref: string | null;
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

  /*
   * Existing batch chosen by the user (or copied by a reversal).
   */
  batch_id: string | null;
  new_batch: NewBatchInput | null;
  reason: string | null;

  /*
   * FR-INV-006 — cost per item BASE unit entered with stock added
   * (receive / positive adjustment). NULL = use the current cost.
   */
  unit_cost_base: string | null;

  /*
   * Reversal: the cost of the original row, reused unchanged
   * (BR-INV-09 — posted costs never change).
   */
  original_unit_cost: string | null;

  /*
   * Phase 3d — supplier of a receipt (copied by a reversal).
   */
  supplier_id: string | null;

  /*
   * WHS — shelf. location_exact: true → only this shelf (explicit
   * shelf, default shelf of a receipt, or the shelf of the reversed
   * row); false → FEFO over every shelf of the warehouse.
   */
  location_id: string | null;
  location_exact: boolean;

  /*
   * FR-INV-007 — stock count line without a batch: the outflow is taken
   * from the unbatched stock only (no FEFO over batches).
   */
  batch_exact?: boolean;

  /*
   * TRF — FEFO skips blocked and expired batches (like an issue).
   */
  fefo_strict?: boolean;

  /*
   * PRD (Q2) — outflow order over the batches: 'fefo' (earliest expiry
   * first, default) or 'fifo' (oldest receipt first).
   */
  pick_strategy?: 'fefo' | 'fifo';
}

/*
 * One row to insert: batch_id NULL = unbatched / negative remainder.
 */
interface RawPart {
  batch_id: string | null;
  location_id: string | null;
  qty: Decimal;
}

interface AllocationPart {
  batch_id: string | null;
  location_id: string | null;
  qty: Decimal;

  /*
   * FR-INV-006 — unit cost (base unit) frozen on the row.
   */
  unit_cost: Decimal;
}

interface PostingContext {
  clientGeneratedId: string;
  actorUserId: string;
  scope: DataScope;
  assignments: AuthorizationAssignment[];

  /*
   * FR-WHS-012 — stock count adjustments are allowed on a frozen
   * warehouse (the count froze it).
   */
  allowFrozenWarehouse?: boolean;

  /*
   * TRF — write-offs from the in-transit warehouse are made by the
   * transfer documents.
   */
  allowSystemWarehouse?: boolean;

  /*
   * FR-WHS-006 — user-driven movements respect the warehouse access
   * grants (POS / purchasing / production postings do not).
   */
  enforceAccess?: boolean;
}

/*
 * FR-INV-007 — adjustment created by a stock count (or another
 * internal document) inside the caller's transaction.
 */
export interface InternalAdjustmentInput {
  item_id: string;
  warehouse_id: string;
  location_id: string | null;
  batch_id: string | null;
  qty_signed: string;
  reason: string;
  source_type: string;
  source_ref_id: string;

  /*
   * TRF — 'waste' writes off stock (qty_signed negative). Default:
   * adjustment.
   */
  movement_type?: 'adjustment' | 'waste';
  allow_system_warehouse?: boolean;
}

/*
 * TRF — stock from one warehouse to another inside the caller's
 * transaction (source → in transit → destination). Same batch, same
 * cost; no average change.
 */
export interface InternalTransferInput {
  item_id: string;
  from_warehouse_id: string;

  /*
   * undefined → FEFO over every shelf; null → unassigned stock only.
   */
  from_location_id?: string | null;

  /*
   * undefined → FEFO over batches (blocked/expired skipped);
   * null → unbatched stock only; string → that batch.
   */
  batch_id?: string | null;

  to_warehouse_id: string;

  /*
   * null → the item's default shelf (or the only shelf of a system
   * warehouse).
   */
  to_location_id: string | null;

  /*
   * Base unit, > 0.
   */
  qty: string;
  source_type: string;
  source_ref_id: string;
  reason: string | null;
}

/*
 * RCP B-4 — one production movement inside the caller's transaction.
 * qty_signed < 0: an ingredient leaves (FEFO over every shelf, blocked
 * and expired batches skipped). qty_signed > 0: the prepared product
 * enters as a new batch at unit_cost_base (cost of the consumed
 * ingredients). No journal entry: stock value moves from one item to
 * another inside the inventory account.
 */
export interface InternalProductionInput {
  item_id: string;
  warehouse_id: string;
  location_id: string | null;

  /*
   * Base unit.
   */
  qty_signed: string;

  /*
   * Stock in only.
   */
  unit_cost_base?: string;
  batch_no?: string;
  expiry_date?: string;

  source_type: string;
  source_ref_id: string;
  reason: string | null;

  /*
   * PRD (Q2) — stock out only: 'fefo' (default) or 'fifo'.
   */
  pick_strategy?: 'fefo' | 'fifo';

  /*
   * PRD (X1_REMAINING, BR-PRD-02) — stock out only: take it from this batch
   * (a manual override chosen at pick time and validated by the caller).
   */
  batch_id?: string;
}

/*
 * WHS — POST /inventory/relocations (shelf → shelf, same warehouse).
 */
export interface RelocationInput {
  item_id: string;
  warehouse_id: string;
  from_location_id: string | null;
  to_location_id: string;
  batch_id?: string;
  qty: number;
  uom_id: string;
  reason?: string;
}

@Injectable()
export class StockMovementsService {
  constructor(
    private readonly stockMovementsRepository: StockMovementsRepository,
    private readonly uomConversionService: UomConversionService,
    private readonly inventoryPostingService: InventoryPostingService,
    private readonly reorderService: ReorderService,
    private readonly supplyLinks: SupplyLinksPolicyService,
    private readonly movementVoucher: MovementVoucherService,
  ) {}

  /*
   * FR-INV-001 / 003 / 004 / 005 / BR-INV-02 / BR-INV-16 / FR-WHS-012
   */
  async createMovement(
    dto: CreateStockMovementDto,
    idempotencyKey: string | undefined,
    actorUserId: string,
    scope: DataScope,
    assignments: AuthorizationAssignment[],
  ): Promise<MovementPostingResult> {
    const clientGeneratedId = this.validateIdempotencyKey(idempotencyKey);

    /*
     * Same Idempotency-Key again → same result, nothing new created.
     */
    const replay = await this.findReplay(clientGeneratedId, scope);

    if (replay) {
      return replay;
    }

    /*
     * Stock from a supplier enters only through a goods receipt (GRN →
     * supplier invoice), never as a loose movement: a supplier debt
     * always needs a document.
     */
    if (
      dto.reversed_movement_id === undefined &&
      dto.movement_type === 'receive' &&
      dto.supplier_id
    ) {
      throw new UnprocessableEntityException({
        code: 'USE_GOODS_RECEIPT',
        message:
          'Receiving from a supplier must go through a purchase goods receipt (Purchasing > Goods receipts).',
      });
    }

    /*
     * Branch store: no warehouse_id → the branch's only warehouse when
     * it is the store (ستور الفرع).
     */
    if (dto.reversed_movement_id === undefined && !dto.warehouse_id) {
      dto.warehouse_id = await this.resolveBranchStore(dto.branch_id, scope);
    }

    const prepared =
      dto.reversed_movement_id !== undefined
        ? await this.prepareReversal(dto, dto.reversed_movement_id)
        : await this.prepareNormalMovement(dto);

    const context: PostingContext = {
      clientGeneratedId,
      actorUserId,
      scope,
      assignments,
      enforceAccess: true,
    };

    let rows: StockMovement[];

    try {
      rows = await this.stockMovementsRepository.transaction(async (trx) => {
        /* a direct movement leaves a posted in / out voucher behind it */
        const voucherPlan = await this.movementVoucher.begin(trx, prepared);

        if (voucherPlan) {
          prepared.reason = this.movementVoucher.reasonFor(voucherPlan);
        }

        const posted = await this.postMovement(trx, prepared, context);

        if (voucherPlan) {
          await this.movementVoucher.finish(
            trx,
            voucherPlan,
            posted,
            context.actorUserId,
          );
        }

        return posted;
      });
    } catch (error) {
      if (hasPostgresCode(error, '23505')) {
        const constraint = (error as { constraint?: unknown }).constraint;

        /*
         * Two requests with the same Idempotency-Key at the same time.
         */
        if (constraint === 'uq_inv_stock_movements_client_gen') {
          const created = await this.findReplay(clientGeneratedId, scope);

          if (created) {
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

    return this.buildResult(rows);
  }

  /*
   * WHS — shelf → shelf in the same warehouse: one negative row on the
   * source shelf and one positive row on the target shelf per batch,
   * same cost, linked by transfer_group_id. No average change, no
   * journal entry.
   */
  async relocate(
    dto: RelocationInput,
    idempotencyKey: string | undefined,
    actorUserId: string,
    scope: DataScope,
    assignments: AuthorizationAssignment[],
  ): Promise<MovementPostingResult> {
    const clientGeneratedId = this.validateIdempotencyKey(idempotencyKey);

    const replay = await this.findReplay(clientGeneratedId, scope);

    if (replay) {
      return replay;
    }

    const qty = new Decimal(dto.qty);

    if (!qty.gt(0)) {
      throw new BadRequestException(['qty must be greater than 0.']);
    }

    if (dto.from_location_id === dto.to_location_id) {
      throw new UnprocessableEntityException({
        code: 'SAME_LOCATION',
        message: 'Source and target shelves must be different.',
      });
    }

    const itemRow = await this.stockMovementsRepository.findItemForMovement(
      dto.item_id,
    );

    if (!itemRow || itemRow.status !== 'active') {
      throw this.itemNotFoundOrInactive();
    }

    const baseQty = await this.convertToBase(
      dto.item_id,
      dto.uom_id,
      itemRow.base_uom_id,
      qty,
    );

    const context: PostingContext = {
      clientGeneratedId,
      actorUserId,
      scope,
      assignments,
      enforceAccess: true,
    };

    const rows = await this.stockMovementsRepository.transaction(
      async (trx) => {
        const item = await this.stockMovementsRepository.lockItem(
          trx,
          dto.item_id,
        );

        if (!item || item.status !== 'active') {
          throw this.itemNotFoundOrInactive();
        }

        const warehouse = await this.stockMovementsRepository.findWarehouse(
          trx,
          dto.warehouse_id,
        );

        if (!warehouse) {
          throw new NotFoundException({
            code: 'WAREHOUSE_NOT_FOUND',
            message: 'Warehouse not found',
          });
        }

        assertBranchInScope(scope, warehouse.branch_id);

        if (warehouse.status === 'frozen') {
          throw new ConflictException({
            code: 'WAREHOUSE_FROZEN',
            message: 'Warehouse is frozen. Movements are not allowed.',
          });
        }

        if (warehouse.archived_at) {
          throw this.warehouseArchived();
        }

        if (dto.from_location_id) {
          await this.assertLocation(
            trx,
            dto.from_location_id,
            warehouse.id,
            false,
          );
        }

        await this.assertLocation(trx, dto.to_location_id, warehouse.id, true);

        const outflow: PreparedMovement = {
          item_id: item.id,
          warehouse_id: warehouse.id,
          movement_type: 'transfer',
          qty_entered: qty.toFixed(4),
          uom_entered_id: dto.uom_id,
          qty_signed: baseQty.negated().toFixed(4),
          reversed_movement_id: null,
          source_type: 'relocation',
          source_ref_id: null,
          batch_id: dto.batch_id ?? null,
          new_batch: null,
          reason: dto.reason?.trim() || null,
          unit_cost_base: null,
          original_unit_cost: null,
          supplier_id: null,
          location_id: dto.from_location_id,
          location_exact: true,
        };

        /*
         * A relocation never creates negative stock.
         */
        const parts = await this.allocateOutflow(
          trx,
          outflow,
          { ...item, allow_negative_stock: false },
          warehouse,
          context,
        );

        const movementGroupId = randomUUID();
        const inserted: StockMovement[] = [];

        for (const part of parts) {
          for (const [side, locationId] of [
            [-1, part.location_id],
            [1, dto.to_location_id],
          ] as const) {
            const signed = side < 0 ? part.qty.negated() : part.qty;

            inserted.push(
              await this.stockMovementsRepository.insert(trx, {
                branch_id: warehouse.branch_id,
                warehouse_id: warehouse.id,
                item_id: item.id,
                movement_type: 'transfer',
                qty_entered: signed.toFixed(4),
                uom_entered_id: item.base_uom_id,
                qty_signed: signed.toFixed(4),
                unit_cost: part.unit_cost.toFixed(4),
                total_cost: part.unit_cost.times(signed).toFixed(4),
                batch_id: part.batch_id,
                location_id: locationId,
                movement_group_id: movementGroupId,
                transfer_group_id: movementGroupId,
                reason: outflow.reason,
                reversed_movement_id: null,
                source_type: 'relocation',
                source_ref_id: null,
                client_generated_id:
                  inserted.length === 0 ? clientGeneratedId : null,
                created_by: actorUserId,
                supplier_id: null,
              }),
            );
          }
        }

        return inserted;
      },
    );

    return this.buildResult(rows);
  }

  /*
   * FR-INV-007 / BR-INV-11 — one adjustment (batch + shelf exact) in the
   * caller's transaction; costed, averaged and journalised like any
   * other movement.
   */
  async postInternalAdjustment(
    trx: Knex.Transaction,
    input: InternalAdjustmentInput,
    actorUserId: string,
    scope: DataScope,
  ): Promise<StockMovement[]> {
    const item = await this.stockMovementsRepository.findItemForMovement(
      input.item_id,
    );

    if (!item) {
      throw this.itemNotFoundOrInactive();
    }

    const movementType = input.movement_type ?? 'adjustment';

    const prepared: PreparedMovement = {
      item_id: input.item_id,
      warehouse_id: input.warehouse_id,
      movement_type: movementType,
      qty_entered:
        movementType === 'waste'
          ? new Decimal(input.qty_signed).abs().toFixed(4)
          : input.qty_signed,
      uom_entered_id: item.base_uom_id,
      qty_signed: input.qty_signed,
      reversed_movement_id: null,
      source_type: input.source_type,
      source_ref_id: input.source_ref_id,
      batch_id: input.batch_id,
      new_batch: null,
      reason: input.reason,
      unit_cost_base: null,
      original_unit_cost: null,
      supplier_id: null,
      location_id: input.location_id,
      location_exact: true,
      batch_exact: true,
    };

    return this.postMovement(trx, prepared, {
      clientGeneratedId: randomUUID(),
      actorUserId,
      scope,
      assignments: [],
      enforceAccess: true,
      allowFrozenWarehouse: true,
      allowSystemWarehouse: input.allow_system_warehouse ?? false,
    });
  }

  /*
   * RCP B-4 — see InternalProductionInput. The caller checks permissions;
   * the data scope is checked on the warehouse like any movement.
   */
  async postProductionMovement(
    trx: Knex.Transaction,
    input: InternalProductionInput,
    actorUserId: string,
    scope: DataScope,
  ): Promise<StockMovement[]> {
    const signed = new Decimal(input.qty_signed);

    if (signed.isZero()) {
      throw new UnprocessableEntityException({
        code: 'ZERO_QUANTITY_MOVEMENT',
        message: 'Movement quantity cannot be zero.',
      });
    }

    const item = await this.stockMovementsRepository.findItemForMovement(
      input.item_id,
    );

    if (!item) {
      throw this.itemNotFoundOrInactive();
    }

    const isInflow = signed.gt(0);

    const prepared: PreparedMovement = {
      item_id: input.item_id,
      warehouse_id: input.warehouse_id,
      movement_type: 'production',
      qty_entered: signed.abs().toFixed(4),
      uom_entered_id: item.base_uom_id,
      qty_signed: signed.toFixed(4),
      reversed_movement_id: null,
      source_type: input.source_type,
      source_ref_id: input.source_ref_id,
      batch_id: isInflow ? null : (input.batch_id ?? null),
      new_batch:
        isInflow && input.batch_no && input.expiry_date
          ? {
              batch_no: input.batch_no,
              expiry_date: input.expiry_date,
              supplier_batch_ref: null,
            }
          : null,
      reason: input.reason,
      unit_cost_base: isInflow ? (input.unit_cost_base ?? null) : null,
      original_unit_cost: null,
      supplier_id: null,
      location_id: input.location_id,
      location_exact: input.location_id !== null,
      fefo_strict: true,
      pick_strategy: isInflow ? undefined : input.pick_strategy,
    };

    return this.postMovement(trx, prepared, {
      clientGeneratedId: randomUUID(),
      actorUserId,
      scope,
      assignments: [],
    });
  }

  /*
   * Inventory vouchers — one voucher line = one normal movement (same
   * validation, costing, FEFO and journal entry as POST
   * /inventory/movements) inside the voucher's transaction.
   */
  async postDocumentMovement(
    trx: Knex.Transaction,
    dto: CreateStockMovementDto,
    actorUserId: string,
    scope: DataScope,
    assignments: AuthorizationAssignment[],
    options?: { supplierReturnOf?: string },
  ): Promise<StockMovement[]> {
    const prepared = await this.prepareNormalMovement(dto);

    /*
     * PUR — a return to a supplier is its own movement type; it stocks
     * out like an issue and its counter account is the supplier's.
     */
    if (options?.supplierReturnOf && prepared.movement_type === 'issue') {
      prepared.movement_type = 'supplier_return';
      prepared.supplier_id = options.supplierReturnOf;
    }

    return this.postMovement(trx, prepared, {
      clientGeneratedId: randomUUID(),
      actorUserId,
      scope,
      assignments,
    });
  }

  /*
   * TRF — move stock between two warehouses (see InternalTransferInput).
   * The caller checks permissions / data scope of the document.
   */
  async postInternalTransfer(
    trx: Knex.Transaction,
    input: InternalTransferInput,
    actorUserId: string,
    options?: { allowFrozenWarehouse?: boolean },
  ): Promise<StockMovement[]> {
    const qty = new Decimal(input.qty);

    if (!qty.gt(0)) {
      throw new BadRequestException(['qty must be greater than 0.']);
    }

    const item = await this.stockMovementsRepository.lockItem(
      trx,
      input.item_id,
    );

    if (!item || item.status !== 'active') {
      throw this.itemNotFoundOrInactive();
    }

    const allowFrozen = options?.allowFrozenWarehouse ?? false;

    const from = await this.requireWarehouse(
      trx,
      input.from_warehouse_id,
      allowFrozen,
    );
    const to = await this.requireWarehouse(
      trx,
      input.to_warehouse_id,
      allowFrozen,
    );

    if (input.from_location_id) {
      await this.assertLocation(trx, input.from_location_id, from.id, false);
    }

    const toLocationId = await this.resolveTargetLocation(
      trx,
      item.id,
      to,
      input.to_location_id,
    );

    const outflow: PreparedMovement = {
      item_id: item.id,
      warehouse_id: from.id,
      movement_type: 'transfer',
      qty_entered: qty.toFixed(4),
      uom_entered_id: item.base_uom_id,
      qty_signed: qty.negated().toFixed(4),
      reversed_movement_id: null,
      source_type: input.source_type,
      source_ref_id: input.source_ref_id,
      batch_id: input.batch_id ?? null,
      new_batch: null,
      reason: input.reason,
      unit_cost_base: null,
      original_unit_cost: null,
      supplier_id: null,
      location_id: input.from_location_id ?? null,
      location_exact: input.from_location_id !== undefined,
      batch_exact: input.batch_id === null,
      fefo_strict: input.batch_id === undefined,
    };

    const context: PostingContext = {
      clientGeneratedId: randomUUID(),
      actorUserId,
      scope: FULL_SCOPE,
      assignments: [],
      enforceAccess: true,
    };

    /*
     * A transfer never creates negative stock.
     */
    const parts = await this.allocateOutflow(
      trx,
      outflow,
      { ...item, allow_negative_stock: false },
      from,
      context,
    );

    const movementGroupId = randomUUID();
    const inserted: StockMovement[] = [];

    for (const part of parts) {
      for (const [warehouse, locationId, signed] of [
        [from, part.location_id, part.qty.negated()],
        [to, toLocationId, part.qty],
      ] as const) {
        inserted.push(
          await this.stockMovementsRepository.insert(trx, {
            branch_id: warehouse.branch_id,
            warehouse_id: warehouse.id,
            item_id: item.id,
            movement_type: 'transfer',
            qty_entered: signed.toFixed(4),
            uom_entered_id: item.base_uom_id,
            qty_signed: signed.toFixed(4),
            unit_cost: part.unit_cost.toFixed(4),
            total_cost: part.unit_cost.times(signed).toFixed(4),
            batch_id: part.batch_id,
            location_id: locationId,
            movement_group_id: movementGroupId,
            transfer_group_id: movementGroupId,
            reason: input.reason,
            reversed_movement_id: null,
            source_type: input.source_type,
            source_ref_id: input.source_ref_id,
            client_generated_id: null,
            created_by: actorUserId,
            supplier_id: null,
          }),
        );
      }
    }

    await this.inventoryPostingService.postMovementGroup(
      trx,
      inserted,
      null,
      actorUserId,
    );

    await this.evaluateReorder(trx, item.id, [from, to]);

    return inserted;
  }

  /*
   * TRF reversal — mirror every row of a transfer group (opposite sign,
   * same warehouse / shelf / batch / cost). Rows that take stock out
   * need that stock to still be there.
   */
  async reverseInternalTransferGroup(
    trx: Knex.Transaction,
    movementGroupId: string,
    sourceType: string,
    sourceRefId: string,
    reason: string,
    actorUserId: string,
  ): Promise<StockMovement[]> {
    const originals = await this.stockMovementsRepository.findGroupRows(
      trx,
      movementGroupId,
    );

    const first = originals[0];

    if (!first) {
      return [];
    }

    const item = await this.stockMovementsRepository.lockItem(
      trx,
      first.item_id,
    );

    if (!item) {
      throw this.itemNotFoundOrInactive();
    }

    const warehouses = new Map<string, MovementWarehouseRow>();

    for (const row of originals) {
      if (!warehouses.has(row.warehouse_id)) {
        const warehouse = await this.requireWarehouse(trx, row.warehouse_id);

        warehouses.set(warehouse.id, warehouse);
      }

      const qty = new Decimal(row.qty_signed);

      if (qty.gt(0)) {
        const available = new Decimal(
          row.batch_id
            ? await this.stockMovementsRepository.sumBatchWarehouse(
                trx,
                row.batch_id,
                row.warehouse_id,
                row.location_id,
              )
            : await this.stockMovementsRepository.sumItemWarehouse(
                trx,
                row.item_id,
                row.warehouse_id,
                row.location_id,
              ),
        );

        if (available.lt(qty)) {
          throw this.insufficientStock(available, qty);
        }
      }
    }

    const reversalGroupId = randomUUID();
    const inserted: StockMovement[] = [];

    for (const row of originals) {
      const signed = new Decimal(row.qty_signed).negated();

      inserted.push(
        await this.stockMovementsRepository.insert(trx, {
          branch_id: row.branch_id,
          warehouse_id: row.warehouse_id,
          item_id: row.item_id,
          movement_type: 'transfer',
          qty_entered: signed.toFixed(4),
          uom_entered_id: row.uom_entered_id,
          qty_signed: signed.toFixed(4),
          unit_cost: row.unit_cost ?? '0',
          total_cost: new Decimal(row.total_cost ?? 0).negated().toFixed(4),
          batch_id: row.batch_id,
          location_id: row.location_id,
          movement_group_id: reversalGroupId,
          transfer_group_id: reversalGroupId,
          reason,
          reversed_movement_id: row.id,
          source_type: sourceType,
          source_ref_id: sourceRefId,
          client_generated_id: null,
          created_by: actorUserId,
          supplier_id: null,
        }),
      );
    }

    await this.inventoryPostingService.postMovementGroup(
      trx,
      inserted,
      null,
      actorUserId,
    );

    await this.evaluateReorder(trx, item.id, [...warehouses.values()]);

    return inserted;
  }

  /*
   * TRF reversal of a write-off (waste) made on the in-transit
   * warehouse: a normal reversal (same cost, average and entry
   * reversed).
   */
  async postInternalReversal(
    trx: Knex.Transaction,
    movementId: string,
    reason: string,
    actorUserId: string,
  ): Promise<StockMovement[]> {
    const original = await this.stockMovementsRepository.findById(
      movementId,
      trx,
    );

    if (!original) {
      throw new NotFoundException({
        code: 'MOVEMENT_NOT_FOUND',
        message: 'Stock movement was not found.',
      });
    }

    const prepared: PreparedMovement = {
      item_id: original.item_id,
      warehouse_id: original.warehouse_id,
      movement_type: original.movement_type,
      qty_entered: new Decimal(original.qty_entered).toFixed(4),
      uom_entered_id: original.uom_entered_id,
      qty_signed: new Decimal(original.qty_signed).negated().toFixed(4),
      reversed_movement_id: original.id,
      source_type: REVERSAL_SOURCE_TYPE,
      source_ref_id: null,
      batch_id: original.batch_id,
      new_batch: null,
      reason,
      unit_cost_base: null,
      original_unit_cost: original.unit_cost,
      supplier_id: original.supplier_id,
      location_id: original.location_id,
      location_exact: true,
    };

    return this.postMovement(trx, prepared, {
      clientGeneratedId: randomUUID(),
      actorUserId,
      scope: FULL_SCOPE,
      assignments: [],
      allowSystemWarehouse: true,
    });
  }

  private async requireWarehouse(
    trx: Knex.Transaction,
    id: string,
    allowFrozen = false,
  ): Promise<MovementWarehouseRow> {
    const warehouse = await this.stockMovementsRepository.findWarehouse(
      trx,
      id,
    );

    if (!warehouse) {
      throw new NotFoundException({
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'Warehouse not found',
      });
    }

    /*
     * FR-WHS-012 / BR-WHS-16 — no movements on a frozen warehouse,
     * except a system relocation ahead of archiving the warehouse
     * itself (checklist item #1).
     */
    if (warehouse.status === 'frozen' && !allowFrozen) {
      throw new ConflictException({
        code: 'WAREHOUSE_FROZEN',
        message: 'Warehouse is frozen. Movements are not allowed.',
      });
    }

    if (warehouse.archived_at) {
      throw this.warehouseArchived();
    }

    return warehouse;
  }

  private warehouseArchived(): ConflictException {
    return new ConflictException({
      code: 'WAREHOUSE_ARCHIVED',
      message: 'This warehouse is archived. Movements are not allowed.',
    });
  }

  /*
   * Target shelf of a transfer: the sent shelf, else the item's default
   * shelf; a system warehouse uses its own (only) shelf.
   */
  private async resolveTargetLocation(
    trx: Knex.Transaction,
    itemId: string,
    warehouse: MovementWarehouseRow,
    locationId: string | null,
  ): Promise<string> {
    if (locationId) {
      await this.assertLocation(trx, locationId, warehouse.id, true);

      return locationId;
    }

    if (warehouse.is_system) {
      const systemShelf =
        await this.stockMovementsRepository.findFirstActiveLocation(
          trx,
          warehouse.id,
        );

      if (systemShelf) {
        return systemShelf;
      }
    }

    const defaultLocation =
      await this.stockMovementsRepository.findDefaultLocation(
        trx,
        itemId,
        warehouse.id,
      );

    if (defaultLocation) {
      return defaultLocation;
    }

    const storeShelf = await this.singleStoreShelf(trx, warehouse.id);

    if (storeShelf) {
      return storeShelf;
    }

    const shelves = await this.stockMovementsRepository.countActiveLocations(
      trx,
      warehouse.id,
    );

    if (shelves === 0) {
      throw new UnprocessableEntityException({
        code: 'WAREHOUSE_HAS_NO_LOCATIONS',
        message: 'Define the shelves of this warehouse first.',
      });
    }

    throw new UnprocessableEntityException({
      code: 'LOCATION_REQUIRED',
      message:
        'location_id is required (or set a default shelf for this item in this warehouse).',
    });
  }

  /*
   * FR-INV-009 — reorder check of every branch touched (system
   * warehouses are not branch stock).
   */
  private async evaluateReorder(
    trx: Knex.Transaction,
    itemId: string,
    warehouses: MovementWarehouseRow[],
  ): Promise<void> {
    const branches = new Map<string, string | null>();

    for (const warehouse of warehouses) {
      if (!warehouse.is_system) {
        branches.set(warehouse.branch_id ?? '-', warehouse.branch_id);
      }
    }

    for (const branchId of branches.values()) {
      await this.reorderService.evaluate(trx, itemId, branchId);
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
      batch_id: query.batch_id,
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
   * The total covers only the warehouses visible in the user's scope.
   */
  /*
   * Pending_Changes E1 — GET /inventory/items/:id/warehouses
   */
  async getItemStockWarehouses(
    itemId: string,
    scope: DataScope,
  ): Promise<ItemStockWarehouse[]> {
    const item =
      await this.stockMovementsRepository.findItemForMovement(itemId);

    if (!item) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    return this.stockMovementsRepository.findItemStockWarehouses(itemId, scope);
  }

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

  /*
   * FR-INV-006 — GET /inventory/items/:id/valuation
   * weighted_average: qty × moving average.
   * fifo: Σ batch qty × batch cost (unbatched stock at the average).
   * Only warehouses inside the user's scope are counted.
   */
  async getItemValuation(
    itemId: string,
    scope: DataScope,
  ): Promise<ItemValuationResult> {
    const item =
      await this.stockMovementsRepository.findItemForMovement(itemId);

    if (!item) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Inventory item was not found.',
      });
    }

    const [warehouses, layerRows] = await Promise.all([
      this.stockMovementsRepository.findItemWarehouseBalances(itemId, scope),
      this.stockMovementsRepository.findValuationLayers(itemId, scope),
    ]);

    const avg = new Decimal(item.moving_avg_cost);

    const qtyOnHand = warehouses.reduce(
      (sum, row) => sum.plus(row.qty_on_hand),
      new Decimal(0),
    );

    const layers = layerRows.map((row) => {
      const cost = row.unit_cost !== null ? new Decimal(row.unit_cost) : avg;

      return {
        batch_id: row.batch_id,
        batch_no: row.batch_no,
        expiry_date: row.expiry_date,
        unit_cost: row.unit_cost,
        qty_on_hand: new Decimal(row.qty_on_hand).toFixed(4),
        value: new Decimal(row.qty_on_hand).times(cost).toFixed(4),
      };
    });

    const batchedQty = layerRows.reduce(
      (sum, row) => sum.plus(row.qty_on_hand),
      new Decimal(0),
    );
    const unbatchedQty = qtyOnHand.minus(batchedQty);

    const totalValue =
      item.costing_method === 'fifo'
        ? layers
            .reduce((sum, layer) => sum.plus(layer.value), new Decimal(0))
            .plus(unbatchedQty.times(avg))
        : qtyOnHand.times(avg);

    return {
      item_id: item.id,
      costing_method: item.costing_method,
      moving_avg_cost: avg.toFixed(4),
      qty_on_hand: qtyOnHand.toFixed(4),
      total_value: totalValue.toFixed(4),
      layers,
      unbatched_qty: unbatchedQty.toFixed(4),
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

  private async findReplay(
    clientGeneratedId: string,
    scope: DataScope,
  ): Promise<MovementPostingResult | undefined> {
    const head =
      await this.stockMovementsRepository.findByClientGeneratedId(
        clientGeneratedId,
      );

    if (!head) {
      return undefined;
    }

    assertBranchInScope(scope, head.branch_id);

    /*
     * Movements created before batches had no group id.
     */
    const rows = head.movement_group_id
      ? await this.stockMovementsRepository.findByGroup(head.movement_group_id)
      : [head];

    return this.buildResult(rows);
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

    const isInflow =
      movementType === 'receive' ||
      (movementType === 'adjustment' && qty.gt(0));

    const supplierId = await this.validateSupplier(dto, movementType);

    const batchInput = await this.validateBatchInput(
      dto,
      movementType,
      isInflow,
    );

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

    const signedQty = isInflow ? baseQty : baseQty.negated();

    const unitCostBase = this.resolveEnteredUnitCost(
      dto,
      movementType,
      isInflow,
      qty.abs(),
      baseQty,
    );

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
      batch_id: batchInput.batch_id,
      new_batch: batchInput.new_batch,
      reason: dto.reason?.trim() || null,
      unit_cost_base: unitCostBase,
      original_unit_cost: null,
      supplier_id: supplierId,
      location_id: dto.location_id ?? null,
      location_exact: dto.location_id !== undefined,
    };
  }

  /*
   * Phase 3d — supplier_id is accepted with receive only.
   * BR-PUR-11: a blacklisted supplier cannot be used.
   */
  private async validateSupplier(
    dto: CreateStockMovementDto,
    movementType: StockMovementType,
  ): Promise<string | null> {
    if (dto.supplier_id === undefined) {
      return null;
    }

    if (movementType !== 'receive') {
      throw new BadRequestException([
        'supplier_id is only allowed with receive movements.',
      ]);
    }

    const supplier = await this.stockMovementsRepository.findSupplier(
      dto.supplier_id,
    );

    if (!supplier) {
      throw new NotFoundException({
        code: 'SUPPLIER_NOT_FOUND',
        message: 'Supplier was not found.',
      });
    }

    if (supplier.status === 'blacklisted') {
      throw new ConflictException({
        code: 'SUPPLIER_BLACKLISTED',
        message: 'This supplier is blacklisted.',
        blacklist_reason: supplier.blacklist_reason,
      });
    }

    if (supplier.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'SUPPLIER_INACTIVE',
        message: 'This supplier is inactive.',
      });
    }

    /*
     * Pending_Changes D7 — receiving from a supplier needs a supply link
     * from that supplier (or "any supplier") to the warehouse.
     */
    await this.supplyLinks.assertSupplierLink(
      supplier.id,
      dto.warehouse_id as string,
    );

    return supplier.id;
  }

  /*
   * FR-INV-006 — unit_cost is the price of ONE entered unit
   * (e.g. one carton). It is stored per item base unit:
   *   base cost = unit_cost × entered qty ÷ base qty.
   * receive: required, > 0 (422 INVALID_UNIT_COST).
   * adjustment (+): optional (default = current item cost).
   * outflows: not allowed — their cost is computed (BR-INV-09).
   */
  private resolveEnteredUnitCost(
    dto: CreateStockMovementDto,
    movementType: StockMovementType,
    isInflow: boolean,
    enteredQty: Decimal,
    baseQty: Decimal,
  ): string | null {
    if (!isInflow) {
      if (dto.unit_cost !== undefined) {
        throw new BadRequestException([
          'unit_cost is only allowed when stock is added; issue cost is calculated.',
        ]);
      }

      return null;
    }

    if (dto.unit_cost === undefined) {
      if (movementType === 'receive') {
        throw new UnprocessableEntityException({
          code: 'UNIT_COST_REQUIRED',
          message: 'unit_cost is required for receive movements.',
        });
      }

      return null;
    }

    const unitCost = new Decimal(dto.unit_cost);

    if (!unitCost.gt(0)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_UNIT_COST',
        message: 'unit_cost must be greater than zero.',
      });
    }

    return unitCost
      .times(enteredQty)
      .dividedBy(baseQty)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
      .toFixed(4);
  }

  /*
   * FR-INV-003 — which batch fields each movement type accepts.
   * Project decision: every item is batch-tracked, so every inflow
   * needs a batch (new or existing) with an expiry date.
   */
  private async validateBatchInput(
    dto: CreateStockMovementDto,
    movementType: StockMovementType,
    isInflow: boolean,
  ): Promise<{ batch_id: string | null; new_batch: NewBatchInput | null }> {
    const hasNewBatchData =
      dto.batch_no !== undefined ||
      dto.expiry_date !== undefined ||
      dto.supplier_batch_ref !== undefined;

    if (!isInflow) {
      if (hasNewBatchData) {
        throw new BadRequestException([
          'batch_no, expiry_date and supplier_batch_ref are only allowed when stock is added.',
        ]);
      }

      return { batch_id: dto.batch_id ?? null, new_batch: null };
    }

    if (movementType === 'receive' && dto.batch_id !== undefined) {
      throw new BadRequestException([
        'batch_id must not be sent with receive; every receipt creates a new batch.',
      ]);
    }

    if (dto.batch_id !== undefined) {
      if (hasNewBatchData) {
        throw new BadRequestException([
          'Send either batch_id or batch_no + expiry_date, not both.',
        ]);
      }

      return { batch_id: dto.batch_id, new_batch: null };
    }

    const batchNo = dto.batch_no?.trim();

    if (!batchNo || !dto.expiry_date) {
      throw new UnprocessableEntityException({
        code: 'BATCH_INFO_REQUIRED',
        message: 'batch_no and expiry_date are required when adding stock.',
      });
    }

    /*
     * FR-INV-003 — the expiry date cannot be before the receipt date.
     */
    if (movementType === 'receive') {
      const today = await fetchRestaurantToday(
        this.stockMovementsRepository.getConnection(),
      );

      if (dto.expiry_date < today) {
        throw new UnprocessableEntityException({
          code: 'INVALID_EXPIRY_DATE',
          message: 'expiry_date cannot be before the receipt date.',
        });
      }
    }

    return {
      batch_id: null,
      new_batch: {
        batch_no: batchNo,
        expiry_date: dto.expiry_date,
        supplier_batch_ref: dto.supplier_batch_ref?.trim() || null,
      },
    };
  }

  /*
   * BR-INV-02 — a new movement pointing to the original, with the
   * opposite signed quantity, on the same batch. The original is
   * never changed.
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
        'batch_id',
        'batch_no',
        'expiry_date',
        'supplier_batch_ref',
        'unit_cost',
        'supplier_id',
        'location_id',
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

    /*
     * A shelf move is two rows; it is undone with another relocation.
     */
    if (original.movement_type === 'transfer') {
      throw new UnprocessableEntityException({
        code: 'TRANSFER_REVERSAL_NOT_ALLOWED',
        message: 'Move the stock back with a new relocation instead.',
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
      batch_id: original.batch_id,
      new_batch: null,
      reason: dto.reason?.trim() || null,
      unit_cost_base: null,
      original_unit_cost: original.unit_cost,
      supplier_id: original.supplier_id,
      location_id: original.location_id,
      location_exact: true,
    };
  }

  private async postMovement(
    trx: Knex.Transaction,
    prepared: PreparedMovement,
    context: PostingContext,
  ): Promise<StockMovement[]> {
    /*
     * Lock the item row: concurrent movements on the same item are
     * applied one after the other (FR-INV-001, NFR-INV-04 — no double
     * FEFO allocation of the same batch quantity).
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
    assertBranchInScope(context.scope, warehouse.branch_id);

    /*
     * FR-WHS-012 / BR-WHS-16 — no movements on a frozen warehouse.
     */
    if (warehouse.status === 'frozen' && !context.allowFrozenWarehouse) {
      throw new ConflictException({
        code: 'WAREHOUSE_FROZEN',
        message: 'Warehouse is frozen. Movements are not allowed.',
      });
    }

    if (warehouse.archived_at) {
      throw this.warehouseArchived();
    }

    /*
     * FR-WHS-003 / 006 — allowed items and access grants of the
     * warehouse (no rows configured = no restriction).
     */
    if (!warehouse.is_system) {
      await assertWarehouseRules(trx, {
        warehouseId: warehouse.id,
        itemId: item.id,
        qtySigned: prepared.qty_signed,
        actorUserId: context.actorUserId,
        enforceAccess: context.enforceAccess ?? false,
        isReversal: prepared.reversed_movement_id !== null,
      });
    }

    /*
     * FR-WHS-010 / 011 — in-transit / scrap stock moves only through
     * transfer vouchers.
     */
    if (warehouse.is_system && !context.allowSystemWarehouse) {
      throw new UnprocessableEntityException({
        code: 'SYSTEM_WAREHOUSE_LOCKED',
        message: 'Movements on system warehouses are made by transfers only.',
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

    const signed = new Decimal(prepared.qty_signed);

    /*
     * FR-INV-006 — item quantity in ALL warehouses before this
     * movement (the weighted average is per item).
     */
    const itemQtyBefore = new Decimal(
      await this.stockMovementsRepository.sumItem(trx, item.id),
    );

    /*
     * WHS — every movement is on a shelf.
     */
    const target = await this.resolveLocation(
      trx,
      prepared,
      item.id,
      warehouse.id,
      signed.gt(0),
    );

    const parts = signed.gt(0)
      ? await this.allocateInflow(trx, target, item, context.actorUserId)
      : await this.allocateOutflow(trx, target, item, warehouse, context);

    const movementGroupId = randomUUID();
    const isSplit = parts.length > 1;

    const rows: StockMovement[] = [];

    for (const [index, part] of parts.entries()) {
      const partSigned = signed.isNegative() ? part.qty.negated() : part.qty;

      /*
       * One row keeps the quantity/unit as entered. When FEFO splits a
       * request, each row is recorded in the item base unit.
       */
      const qtyEntered = isSplit
        ? prepared.movement_type === 'adjustment'
          ? partSigned
          : part.qty
        : new Decimal(prepared.qty_entered);

      const record: CreateStockMovementRecord = {
        branch_id: warehouse.branch_id,
        warehouse_id: warehouse.id,
        item_id: prepared.item_id,
        movement_type: prepared.movement_type,
        qty_entered: qtyEntered.toFixed(4),
        uom_entered_id: isSplit ? item.base_uom_id : prepared.uom_entered_id,
        qty_signed: partSigned.toFixed(4),
        unit_cost: part.unit_cost.toFixed(4),
        total_cost: part.unit_cost.times(partSigned).toFixed(4),
        batch_id: part.batch_id,
        location_id: part.location_id,
        movement_group_id: movementGroupId,
        reason: prepared.reason,
        reversed_movement_id: prepared.reversed_movement_id,
        source_type: prepared.source_type,
        source_ref_id: prepared.source_ref_id,
        client_generated_id: index === 0 ? context.clientGeneratedId : null,
        created_by: context.actorUserId,
        supplier_id: prepared.supplier_id,
      };

      rows.push(await this.stockMovementsRepository.insert(trx, record));
    }

    await this.updateMovingAverage(trx, prepared, item, itemQtyBefore, parts);

    /*
     * Phase 3d — automatic journal entry in the same transaction: if it
     * fails (missing mapping, closed period…) the movement is rolled back.
     */
    await this.inventoryPostingService.postMovementGroup(
      trx,
      rows,
      prepared.supplier_id,
      context.actorUserId,
    );

    /*
     * FR-INV-009 — reorder check of the branch, same transaction.
     */
    await this.evaluateReorder(trx, item.id, [warehouse]);

    return rows;
  }

  /*
   * FR-INV-006 — weighted average per item, kept for BOTH methods so a
   * later switch of costing_method needs no recalculation.
   * - Stock added (receive / + adjustment / reversal of an issue):
   *     avg = (qty_before × avg + qty × cost) ÷ (qty_before + qty)
   *     (no stock before → avg = cost)
   * - Stock leaving: avg = remaining value ÷ remaining qty.
   */
  private async updateMovingAverage(
    trx: Knex.Transaction,
    prepared: PreparedMovement,
    item: LockedItemRow,
    qtyBefore: Decimal,
    parts: AllocationPart[],
  ): Promise<void> {
    const signed = new Decimal(prepared.qty_signed);
    const avg = new Decimal(item.moving_avg_cost);

    let nextAvg: Decimal | null = null;

    if (signed.gt(0)) {
      const value = parts.reduce(
        (sum, part) => sum.plus(part.qty.times(part.unit_cost)),
        new Decimal(0),
      );
      const qtyAfter = qtyBefore.plus(signed);

      nextAvg =
        qtyBefore.gt(0) && qtyAfter.gt(0)
          ? qtyBefore.times(avg).plus(value).dividedBy(qtyAfter)
          : value.dividedBy(signed);
    } else {
      /*
       * Stock leaving: the average stays = remaining value ÷ remaining
       * qty. With weighted_average the value left equals qty × avg, so
       * the average does not move; with FIFO (batch cost) or a reversed
       * receipt it is corrected, keeping a later method switch right.
       */
      const value = parts.reduce(
        (sum, part) => sum.plus(part.qty.times(part.unit_cost)),
        new Decimal(0),
      );
      const qtyAfter = qtyBefore.plus(signed);

      if (qtyAfter.gt(0)) {
        const remaining = qtyBefore.times(avg).minus(value);

        nextAvg = remaining.gt(0) ? remaining.dividedBy(qtyAfter) : avg;
      }
    }

    if (nextAvg === null) {
      return;
    }

    const rounded = nextAvg.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

    if (!rounded.equals(avg)) {
      await this.stockMovementsRepository.updateItemMovingAverage(
        trx,
        item.id,
        rounded.toFixed(4),
      );
    }
  }

  /*
   * FR-INV-006 — cost of stock leaving:
   * - weighted_average → the item's current moving average.
   * - fifo → the cost of the batch actually consumed (batches are the
   *   FIFO layers; FEFO decides the order). Unbatched stock → average.
   * - reversal → the original row's cost.
   */
  private async costOutflowParts(
    trx: Knex.Transaction,
    prepared: PreparedMovement,
    item: LockedItemRow,
    parts: RawPart[],
  ): Promise<AllocationPart[]> {
    const avg = new Decimal(item.moving_avg_cost);

    if (prepared.reversed_movement_id) {
      const cost =
        prepared.original_unit_cost !== null
          ? new Decimal(prepared.original_unit_cost)
          : avg;

      return parts.map((part) => ({ ...part, unit_cost: cost }));
    }

    if (item.costing_method !== 'fifo') {
      return parts.map((part) => ({ ...part, unit_cost: avg }));
    }

    const batchIds = parts
      .map((part) => part.batch_id)
      .filter((id): id is string => id !== null);

    const costs = await this.stockMovementsRepository.findBatchCosts(
      trx,
      batchIds,
    );
    const costById = new Map(costs.map((row) => [row.id, row.unit_cost]));

    return parts.map((part) => {
      const batchCost = part.batch_id ? costById.get(part.batch_id) : null;

      return {
        ...part,
        unit_cost:
          batchCost !== null && batchCost !== undefined
            ? new Decimal(batchCost)
            : avg,
      };
    });
  }

  /*
   * Stock added: receive / positive adjustment / reversal of an outflow.
   */
  private async allocateInflow(
    trx: Knex.Transaction,
    prepared: PreparedMovement,
    item: LockedItemRow,
    actorUserId: string,
  ): Promise<AllocationPart[]> {
    const qty = new Decimal(prepared.qty_signed);
    const avg = new Decimal(item.moving_avg_cost);

    /*
     * Reversal of an issue: stock comes back at the cost it left with.
     */
    if (prepared.reversed_movement_id) {
      const cost =
        prepared.original_unit_cost !== null
          ? new Decimal(prepared.original_unit_cost)
          : avg;

      return [
        {
          batch_id: prepared.batch_id,
          location_id: prepared.location_id,
          qty,
          unit_cost: cost,
        },
      ];
    }

    if (prepared.new_batch) {
      const cost =
        prepared.unit_cost_base !== null
          ? new Decimal(prepared.unit_cost_base)
          : avg;

      const batchId = await this.stockMovementsRepository.insertBatch(trx, {
        item_id: item.id,
        batch_no: prepared.new_batch.batch_no,
        supplier_batch_ref: prepared.new_batch.supplier_batch_ref,
        expiry_date: prepared.new_batch.expiry_date,
        qty_received: qty.toFixed(4),
        unit_cost: cost.toFixed(4),
        source_type: prepared.movement_type,
        created_by: actorUserId,
      });

      return [
        {
          batch_id: batchId,
          location_id: prepared.location_id,
          qty,
          unit_cost: cost,
        },
      ];
    }

    /*
     * Positive adjustment on an existing batch: entered cost, else the
     * batch cost (FIFO) or the average.
     */
    let cost =
      prepared.unit_cost_base !== null
        ? new Decimal(prepared.unit_cost_base)
        : avg;

    if (prepared.batch_id) {
      const batch = await this.getBatchOfItem(trx, prepared.batch_id, item.id);

      if (
        prepared.unit_cost_base === null &&
        item.costing_method === 'fifo' &&
        batch.unit_cost !== null
      ) {
        cost = new Decimal(batch.unit_cost);
      }
    }

    return [
      {
        batch_id: prepared.batch_id,
        location_id: prepared.location_id,
        qty,
        unit_cost: cost,
      },
    ];
  }

  /*
   * Stock removed: issue / waste / negative adjustment / reversal of an
   * inflow. BR-INV-16 + project decision on negative stock.
   */
  private async allocateOutflow(
    trx: Knex.Transaction,
    prepared: PreparedMovement,
    item: LockedItemRow,
    warehouse: MovementWarehouseRow,
    context: PostingContext,
  ): Promise<AllocationPart[]> {
    const needed = new Decimal(prepared.qty_signed).abs();

    /*
     * WHS — FEFO over every shelf unless a shelf is fixed.
     */
    const location: LocationFilter = prepared.location_exact
      ? prepared.location_id
      : undefined;

    /* BR-WHS-12 — the warehouse can forbid it even when the item allows */
    const allowNegative =
      item.allow_negative_stock &&
      (await this.stockMovementsRepository.getAllowNegativeSetting(trx)) &&
      (await warehouseAllowsNegative(trx, warehouse.id));

    const total = new Decimal(
      await this.stockMovementsRepository.sumItemWarehouse(
        trx,
        item.id,
        warehouse.id,
        location,
      ),
    );

    const assertTotal = (): void => {
      if (!allowNegative && total.minus(needed).isNegative()) {
        throw this.insufficientStock(total, needed);
      }
    };

    /*
     * Reversal of an inflow: same batch as the original. A batch can
     * never go below zero.
     */
    if (prepared.reversed_movement_id) {
      assertTotal();

      if (prepared.batch_id) {
        await this.assertBatchQty(
          trx,
          prepared.batch_id,
          warehouse.id,
          needed,
          location,
        );
      }

      return this.costOutflowParts(trx, prepared, item, [
        {
          batch_id: prepared.batch_id,
          location_id: prepared.location_id,
          qty: needed,
        },
      ]);
    }

    /*
     * FR-INV-007 — count line without a batch: unbatched stock of the
     * counted shelf only (the count already checked the quantity).
     */
    if (prepared.batch_exact && !prepared.batch_id) {
      return this.costOutflowParts(trx, prepared, item, [
        {
          batch_id: null,
          location_id: location ?? null,
          qty: needed,
        },
      ]);
    }

    const today = await fetchRestaurantToday(trx);
    const isIssue =
      prepared.movement_type === 'issue' ||
      prepared.movement_type === 'supplier_return' ||
      prepared.fefo_strict === true;

    const batches = await this.stockMovementsRepository.findBatchRemainings(
      trx,
      item.id,
      warehouse.id,
      location,
    );

    /*
     * FEFO candidates: not blocked, quantity left, and for an issue
     * not expired (expired stock leaves only as waste/adjustment).
     */
    const usable = batches.filter(
      (row) =>
        !row.is_blocked &&
        new Decimal(row.qty).gt(0) &&
        (!isIssue || daysBetween(today, row.expiry_date) >= 0),
    );

    /*
     * PRD (Q2) — FIFO: oldest receipt first (stable sort keeps the
     * FEFO order between batches received at the same time).
     */
    if (prepared.pick_strategy === 'fifo') {
      usable.sort(
        (a, b) =>
          new Date(a.received_at).getTime() - new Date(b.received_at).getTime(),
      );
    }

    if (prepared.batch_id) {
      assertTotal();

      await this.validateExplicitBatch(
        trx,
        prepared,
        item,
        warehouse,
        usable,
        today,
        needed,
        context,
        location,
      );

      /*
       * The chosen batch may sit on several shelves.
       */
      const batchRows = batches.filter(
        (row) =>
          row.batch_id === prepared.batch_id && new Decimal(row.qty).gt(0),
      );

      return this.costOutflowParts(
        trx,
        prepared,
        item,
        this.takeFromRows(batchRows, needed),
      );
    }

    assertTotal();

    /*
     * FR-INV-004 — FEFO: earliest expiry first.
     */
    const parts: RawPart[] = [];
    let remaining = needed;

    for (const row of usable) {
      if (!remaining.gt(0)) {
        break;
      }

      const take = Decimal.min(remaining, new Decimal(row.qty));

      parts.push({
        batch_id: row.batch_id,
        location_id: row.location_id,
        qty: take,
      });
      remaining = remaining.minus(take);
    }

    /*
     * Stock without a batch (movements from before batches existed).
     */
    const batchedTotal = batches.reduce(
      (sum, row) => sum.plus(row.qty),
      new Decimal(0),
    );
    const unbatched = total.minus(batchedTotal);

    if (remaining.gt(0) && unbatched.gt(0)) {
      const take = Decimal.min(remaining, unbatched);

      parts.push({ batch_id: null, location_id: location ?? null, qty: take });
      remaining = remaining.minus(take);
    }

    if (remaining.gt(0)) {
      if (!allowNegative) {
        /*
         * Enough stock in total, but only in blocked/expired batches.
         */
        throw new ConflictException({
          code: 'NO_AVAILABLE_BATCH',
          message:
            'Stock exists only in blocked or expired batches. Choose a batch explicitly or use waste.',
          qty_on_hand: total.toFixed(4),
          qty_available: needed.minus(remaining).toFixed(4),
          qty_requested: needed.toFixed(4),
        });
      }

      /*
       * Negative stock allowed (setting + item): the uncovered part is
       * posted without a batch.
       */
      parts.push({
        batch_id: null,
        location_id: location ?? null,
        qty: remaining,
      });
    }

    return this.costOutflowParts(trx, prepared, item, parts);
  }

  /*
   * An outflow on a batch chosen by the user.
   */
  private async validateExplicitBatch(
    trx: Knex.Transaction,
    prepared: PreparedMovement,
    item: LockedItemRow,
    warehouse: MovementWarehouseRow,
    usable: BatchRemainingRow[],
    today: string,
    needed: Decimal,
    context: PostingContext,
    location: LocationFilter,
  ): Promise<void> {
    const batchId = prepared.batch_id as string;
    const batch = await this.getBatchOfItem(trx, batchId, item.id);

    if (prepared.movement_type === 'issue') {
      if (batch.is_blocked) {
        throw new ConflictException({
          code: 'BATCH_BLOCKED',
          message: 'This batch is blocked and cannot be issued.',
        });
      }

      if (daysBetween(today, batch.expiry_date) < 0) {
        throw new UnprocessableEntityException({
          code: 'BATCH_EXPIRED',
          message: 'This batch is expired. Record it as waste instead.',
        });
      }

      /*
       * BR-INV-06 — choosing a batch other than the FEFO batch needs
       * inv.movement.override_fefo and a reason.
       */
      const fefoBatchId = usable[0]?.batch_id;

      if (fefoBatchId !== undefined && fefoBatchId !== batchId) {
        const allowed = hasPermissionForBranch(
          context.assignments,
          OVERRIDE_FEFO_PERMISSION,
          warehouse.branch_id,
        );

        if (!allowed) {
          throw new ForbiddenException({
            code: 'FEFO_OVERRIDE_NOT_ALLOWED',
            message: `Permission '${OVERRIDE_FEFO_PERMISSION}' is required to issue from a batch other than the FEFO batch.`,
            fefo_batch_id: fefoBatchId,
          });
        }

        if (!prepared.reason || prepared.reason.length < 3) {
          throw new UnprocessableEntityException({
            code: 'OVERRIDE_REASON_REQUIRED',
            message: 'A reason is required to override FEFO.',
            fefo_batch_id: fefoBatchId,
          });
        }
      }
    }

    await this.assertBatchQty(trx, batchId, warehouse.id, needed, location);
  }

  private async getBatchOfItem(
    trx: Knex.Transaction,
    batchId: string,
    itemId: string,
  ): Promise<MovementBatchRow> {
    const batch = await this.stockMovementsRepository.findBatch(trx, batchId);

    if (!batch || batch.item_id !== itemId) {
      throw new NotFoundException({
        code: 'BATCH_NOT_FOUND',
        message: 'Batch was not found for this item.',
      });
    }

    return batch;
  }

  private async assertBatchQty(
    trx: Knex.Transaction,
    batchId: string,
    warehouseId: string,
    needed: Decimal,
    location: LocationFilter,
  ): Promise<void> {
    const available = new Decimal(
      await this.stockMovementsRepository.sumBatchWarehouse(
        trx,
        batchId,
        warehouseId,
        location,
      ),
    );

    if (available.lessThan(needed)) {
      throw new ConflictException({
        code: 'INSUFFICIENT_BATCH_STOCK',
        message: 'Not enough quantity in this batch in this warehouse.',
        batch_id: batchId,
        qty_in_batch: available.toFixed(4),
        qty_requested: needed.toFixed(4),
      });
    }
  }

  /*
   * Takes `needed` from rows in their order (FEFO / shelf order).
   */
  private takeFromRows(rows: BatchRemainingRow[], needed: Decimal): RawPart[] {
    const parts: RawPart[] = [];
    let remaining = needed;

    for (const row of rows) {
      if (!remaining.gt(0)) {
        break;
      }

      const take = Decimal.min(remaining, new Decimal(row.qty));

      parts.push({
        batch_id: row.batch_id,
        location_id: row.location_id,
        qty: take,
      });
      remaining = remaining.minus(take);
    }

    return parts;
  }

  /*
   * WHS (project decision: shelves are mandatory).
   * - Stock in: the sent shelf, else the item's default shelf in the
   *   warehouse; none → 422 LOCATION_REQUIRED (or
   *   WAREHOUSE_HAS_NO_LOCATIONS when the warehouse has no shelf).
   * - Stock out: the sent shelf, else FEFO over every shelf.
   * - Reversal: the shelf of the reversed row.
   */
  private async resolveLocation(
    trx: Knex.Transaction,
    prepared: PreparedMovement,
    itemId: string,
    warehouseId: string,
    isInflow: boolean,
  ): Promise<PreparedMovement> {
    if (prepared.reversed_movement_id) {
      return prepared;
    }

    if (prepared.location_id) {
      await this.assertLocation(
        trx,
        prepared.location_id,
        warehouseId,
        isInflow,
      );

      return prepared;
    }

    if (!isInflow) {
      return prepared;
    }

    const defaultLocation =
      await this.stockMovementsRepository.findDefaultLocation(
        trx,
        itemId,
        warehouseId,
      );

    if (defaultLocation) {
      return {
        ...prepared,
        location_id: defaultLocation,
        location_exact: true,
      };
    }

    const storeShelf = await this.singleStoreShelf(trx, warehouseId);

    if (storeShelf) {
      return {
        ...prepared,
        location_id: storeShelf,
        location_exact: true,
      };
    }

    const shelves = await this.stockMovementsRepository.countActiveLocations(
      trx,
      warehouseId,
    );

    if (shelves === 0) {
      throw new UnprocessableEntityException({
        code: 'WAREHOUSE_HAS_NO_LOCATIONS',
        message: 'Define the shelves of this warehouse first.',
      });
    }

    throw new UnprocessableEntityException({
      code: 'LOCATION_REQUIRED',
      message:
        'location_id is required (or set a default shelf for this item in this warehouse).',
    });
  }

  /*
   * Branch store with exactly one active shelf → that shelf is used
   * automatically.
   */
  private async singleStoreShelf(
    trx: Knex.Transaction,
    warehouseId: string,
  ): Promise<string | null> {
    const isStore = await this.stockMovementsRepository.isStoreWarehouse(
      trx,
      warehouseId,
    );

    if (!isStore) {
      return null;
    }

    const shelves = await this.stockMovementsRepository.countActiveLocations(
      trx,
      warehouseId,
    );

    return shelves === 1
      ? this.stockMovementsRepository.findFirstActiveLocation(trx, warehouseId)
      : null;
  }

  private async resolveBranchStore(
    branchId: string | undefined,
    scope: DataScope,
  ): Promise<string> {
    if (!branchId) {
      throw new UnprocessableEntityException({
        code: 'WAREHOUSE_REQUIRED',
        message:
          'warehouse_id (or branch_id of a branch with a store) is required.',
      });
    }

    assertBranchInScope(scope, branchId);

    const rows = await this.stockMovementsRepository.transaction((trx) =>
      this.stockMovementsRepository.findBranchWarehouses(trx, branchId),
    );

    if (rows.length === 1 && rows[0].warehouse_type === 'store') {
      return rows[0].id;
    }

    throw new UnprocessableEntityException({
      code: 'WAREHOUSE_REQUIRED',
      message: 'This branch has several warehouses; send warehouse_id.',
    });
  }

  private async assertLocation(
    trx: Knex.Transaction,
    locationId: string,
    warehouseId: string,
    mustBeActive: boolean,
  ): Promise<void> {
    const location = await this.stockMovementsRepository.findLocation(
      trx,
      locationId,
    );

    if (!location || location.warehouse_id !== warehouseId) {
      throw new UnprocessableEntityException({
        code: 'LOCATION_NOT_IN_WAREHOUSE',
        message: 'This shelf does not belong to the warehouse.',
      });
    }

    if (mustBeActive && !location.is_active) {
      throw new UnprocessableEntityException({
        code: 'LOCATION_INACTIVE',
        message: 'This shelf is inactive.',
      });
    }
  }

  private async buildResult(
    rows: StockMovement[],
  ): Promise<MovementPostingResult> {
    const first = rows[0];

    if (!first) {
      throw new Error('Movement group has no rows.');
    }

    const batchIds = [
      ...new Set(
        rows
          .map((row) => row.batch_id)
          .filter((id): id is string => id !== null),
      ),
    ];

    const batches =
      await this.stockMovementsRepository.findBatchesByIds(batchIds);
    const batchById = new Map(batches.map((batch) => [batch.id, batch]));

    const allocations: MovementAllocation[] = rows.map((row) => {
      const batch = row.batch_id ? batchById.get(row.batch_id) : undefined;

      return {
        movement_id: row.id,
        location_id: row.location_id,
        batch_id: row.batch_id,
        batch_no: batch?.batch_no ?? null,
        expiry_date: batch?.expiry_date ?? null,
        qty_signed: new Decimal(row.qty_signed).toFixed(4),
      };
    });

    const total = rows.reduce(
      (sum, row) => sum.plus(row.qty_signed),
      new Decimal(0),
    );

    const journalEntry = await this.inventoryPostingService.findEntryForGroup(
      this.stockMovementsRepository.getConnection(),
      first.movement_group_id,
    );

    return {
      journal_entry: journalEntry,
      movement_group_id: first.movement_group_id,
      movement_type: first.movement_type,
      item_id: first.item_id,
      warehouse_id: first.warehouse_id,
      branch_id: first.branch_id,
      qty_signed_total: total.toFixed(4),
      allocations,
      movements: rows,
    };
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

  private insufficientStock(
    onHand: Decimal,
    requested: Decimal,
  ): ConflictException {
    return new ConflictException({
      code: 'INSUFFICIENT_STOCK',
      message: 'Insufficient stock for this movement.',
      qty_on_hand: onHand.toFixed(4),
      qty_requested: requested.toFixed(4),
    });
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
