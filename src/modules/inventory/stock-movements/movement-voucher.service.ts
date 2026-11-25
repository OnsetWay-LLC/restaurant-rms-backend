import { HttpException, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { VouchersRepository } from '../vouchers/vouchers.repository';

import type { StockMovement } from './stock-movements.types';

const APP_SCHEMA = 'app';

interface SettingsRow {
  auto_voucher_for_movements: boolean;
}

interface VoucherTypeRow {
  id: string;
  direction: 'in' | 'out';
  number_prefix: string | null;
}

interface WarehouseBranchRow {
  branch_id: string | null;
}

export interface AutoVoucherInput {
  movement_type: string;
  qty_signed: string;
  warehouse_id: string;
  reversed_movement_id: string | null;
  source_type: string;
  reason: string | null;
}

export interface AutoVoucherPlan {
  type: VoucherTypeRow;
  number: string;
  warehouse_id: string;
  branch_id: string | null;
  note: string | null;
}

/*
 * A direct movement (movements screen) leaves a numbered, posted
 * in / out voucher behind it, so every stock movement has a document.
 * Built in the movement's own transaction: the voucher is numbered
 * first (its number goes into the movement reason), then written after
 * the movement is posted with the link to its movement group.
 */
@Injectable()
export class MovementVoucherService {
  constructor(private readonly vouchersRepository: VouchersRepository) {}

  /*
   * null → no voucher (reversal, internal document, owner switched it
   * off, or no matching voucher type is set up).
   */
  async begin(
    trx: Knex.Transaction,
    input: AutoVoucherInput,
  ): Promise<AutoVoucherPlan | null> {
    if (input.reversed_movement_id !== null) return null;
    if (input.source_type !== 'manual') return null;

    const effect = this.effectOf(input.movement_type, input.qty_signed);

    if (!effect) return null;

    const settingsRows = await trx('inv_settings')
      .withSchema(APP_SCHEMA)
      .select<SettingsRow[]>('auto_voucher_for_movements')
      .where('id', 1)
      .limit(1);

    const settings = settingsRows[0];

    if (settings && !settings.auto_voucher_for_movements) return null;

    const typeRows = await trx('inv_voucher_types')
      .withSchema(APP_SCHEMA)
      .select<VoucherTypeRow[]>('id', 'direction', 'number_prefix')
      .where('direction', effect.direction)
      .where('base_effect', effect.base_effect)
      .where('is_active', true)
      .orderBy([
        { column: 'is_system', order: 'desc' },
        { column: 'sort_order', order: 'asc' },
      ])
      .limit(1);

    const type = typeRows[0];

    if (!type) return null;

    const warehouseRows = await trx('warehouses')
      .withSchema(APP_SCHEMA)
      .select<WarehouseBranchRow[]>('branch_id')
      .where('id', input.warehouse_id)
      .limit(1);

    const warehouse = warehouseRows[0];

    const branchId = warehouse?.branch_id ?? null;
    let number: string;

    try {
      number = await this.vouchersRepository.nextNumber(trx, type, branchId);
    } catch (error) {
      /*
       * Inventory not activated for the branch (guard) → the movement
       * goes on without a voucher, as before. A database error is never
       * swallowed: the transaction would be unusable anyway.
       */
      if (error instanceof HttpException) return null;

      throw error;
    }

    return {
      type,
      number,
      warehouse_id: input.warehouse_id,
      branch_id: branchId,
      note: input.reason,
    };
  }

  /* the text stored as the movement reason: voucher number first */
  reasonFor(plan: AutoVoucherPlan): string {
    return (plan.note ? `${plan.number} — ${plan.note}` : plan.number).slice(
      0,
      500,
    );
  }

  async finish(
    trx: Knex.Transaction,
    plan: AutoVoucherPlan,
    rows: StockMovement[],
    actorUserId: string,
  ): Promise<void> {
    const first = rows[0];

    if (!first) return;

    const inflow = new Decimal(first.qty_signed).gt(0);
    const single = rows.length === 1;

    const qty = rows.reduce(
      (sum, row) => sum.plus(new Decimal(row.qty_entered).abs()),
      new Decimal(0),
    );
    const totalCost = rows.reduce(
      (sum, row) => sum.plus(new Decimal(row.total_cost ?? '0').abs()),
      new Decimal(0),
    );

    const now = new Date();
    const voucher = await this.vouchersRepository.insertVoucher(trx, {
      voucher_number: plan.number,
      direction: plan.type.direction,
      voucher_type_id: plan.type.id,
      warehouse_id: plan.warehouse_id,
      branch_id: plan.branch_id,
      supplier_id: null,
      reference_no: null,
      notes: plan.note ? plan.note.slice(0, 500) : null,
      status: 'posted',
      is_automatic: true,
      created_by: actorUserId,
      posted_at: now,
      posted_by: actorUserId,
    });

    await this.vouchersRepository.replaceLines(trx, voucher.id, [
      {
        voucher_id: voucher.id,
        line_no: 1,
        item_id: first.item_id,
        qty: qty.toFixed(4),
        uom_id: first.uom_entered_id,
        location_id: single ? first.location_id : null,
        batch_id: single ? first.batch_id : null,
        unit_cost: inflow ? first.unit_cost : null,
        notes: plan.note ? plan.note.slice(0, 500) : null,
        movement_group_id: first.movement_group_id,
        total_cost: totalCost.toFixed(4),
      },
    ]);
  }

  private effectOf(
    movementType: string,
    qtySigned: string,
  ): { direction: 'in' | 'out'; base_effect: string } | null {
    if (movementType === 'receive') {
      return { direction: 'in', base_effect: 'opening' };
    }

    if (movementType === 'issue') {
      return { direction: 'out', base_effect: 'issue' };
    }

    if (movementType === 'waste') {
      return { direction: 'out', base_effect: 'waste' };
    }

    if (movementType === 'adjustment') {
      return new Decimal(qtySigned).gt(0)
        ? { direction: 'in', base_effect: 'adjustment' }
        : { direction: 'out', base_effect: 'adjustment' };
    }

    return null;
  }
}
