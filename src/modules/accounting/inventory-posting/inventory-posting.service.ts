import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { MappingKey } from '../accounting.constants';
import { FiscalService } from '../fiscal/fiscal.service';
import { PostingService } from '../journal-entries/posting.service';
import { MappingsService } from '../mappings/mappings.service';

import { SupplierAccountsService } from './supplier-accounts.service';

import type {
  ItemLabelRow,
  MovementGroupRow,
  PostedEntryRef,
  PostingMovementRow,
  PostingWarehouseRow,
  SourceEntryRow,
  SupplierAccountRow,
} from './inventory-posting.types';

const APP_SCHEMA = 'app';
const SOURCE_MODULE = 'INV';

/*
 * Counter account of each movement type (the other side is always the
 * `inventory` account). receive: the supplier's account, or
 * opening_balances when no supplier is sent (opening stock).
 */
const COUNTER_KEY: Partial<Record<string, MappingKey>> = {
  issue: 'cogs',
  waste: 'waste_expense',
  adjustment: 'inventory_adjustment',
  receive: 'opening_balances',
};

/*
 * Phase 3d — automatic journal entry for every inventory movement
 * (one entry per movement group), posted in the movement's transaction:
 * if the entry fails, the movement is rolled back.
 *
 *   stock in  → Dr inventory      / Cr counter
 *   stock out → Dr counter        / Cr inventory
 *
 * Accounting is "on" once the fiscal year start is set; before that
 * movements are not posted (no history is posted retroactively).
 */
@Injectable()
export class InventoryPostingService {
  constructor(
    private readonly postingService: PostingService,
    private readonly mappingsService: MappingsService,
    private readonly fiscalService: FiscalService,
    private readonly supplierAccountsService: SupplierAccountsService,
  ) {}

  async postMovementGroup(
    trx: Knex.Transaction,
    rows: PostingMovementRow[],
    supplierId: string | null,
    actorUserId: string,
  ): Promise<PostedEntryRef | null> {
    const first = rows[0];

    if (!first?.movement_group_id) {
      return null;
    }

    const settings = await this.fiscalService.getSettingsRow(trx);

    if (settings.fiscal_year_start_month === null) {
      return null;
    }

    /*
     * A reversal is posted only if the original movement was posted
     * (movements from before accounting was on have no entry).
     */
    if (
      first.reversed_movement_id &&
      !(await this.isOriginalPosted(trx, first.reversed_movement_id))
    ) {
      return null;
    }

    /*
     * TRF — stock moving between warehouses (source → in transit →
     * destination): stock account against stock account.
     */
    if (first.movement_type === 'transfer') {
      return this.postTransferGroup(trx, rows, actorUserId);
    }

    const counterKey = COUNTER_KEY[first.movement_type];

    if (!counterKey) {
      return null;
    }

    const amount = rows
      .reduce((sum, row) => sum.plus(row.total_cost ?? 0), new Decimal(0))
      .abs();

    /*
     * Zero-cost stock has no accounting value.
     */
    if (amount.isZero()) {
      return null;
    }

    const stockIn = rows
      .reduce((sum, row) => sum.plus(row.qty_signed), new Decimal(0))
      .gt(0);

    const branchId = first.branch_id;

    const inventoryKeys = await this.inventoryKeysOf(trx, [first.warehouse_id]);

    const inventoryAccountId = await this.mappingsService.resolveAccountId(
      inventoryKeys.get(first.warehouse_id) ?? 'inventory',
      branchId,
      trx,
    );

    const counterAccountId = await this.resolveCounterAccount(
      trx,
      first.movement_type,
      counterKey,
      branchId,
      supplierId,
      actorUserId,
    );

    const item = await trx<ItemLabelRow>('inv_items')
      .withSchema(APP_SCHEMA)
      .select('id', 'sku', 'name')
      .where({ id: first.item_id })
      .first();

    const value = amount.toFixed(4);
    const debitAccount = stockIn ? inventoryAccountId : counterAccountId;
    const creditAccount = stockIn ? counterAccountId : inventoryAccountId;

    const entry = await this.postingService.postEntry(
      trx,
      {
        entry_date: await this.fiscalService.today(trx),
        entry_type: 'inventory',
        description:
          `${first.reversed_movement_id ? 'Reversal of ' : ''}` +
          `inventory ${first.movement_type}` +
          `${item ? ` — ${item.sku} ${item.name}` : ''}`,
        source_module: SOURCE_MODULE,
        source_event_id: first.movement_group_id,
        /* ACC-FX: stock costs are in the branch currency */
        amounts_in: 'branch_currency',
        lines: [
          { account_id: debitAccount, branch_id: branchId, debit: value },
          { account_id: creditAccount, branch_id: branchId, credit: value },
        ],
      },
      actorUserId,
    );

    return { id: entry.id, entry_number: entry.entry_number };
  }

  /*
   * TRF — one line per stock account + branch, netted:
   *   issue    → Dr goods in transit   / Cr inventory (source)
   *   receipt  → Dr inventory (target) / Cr goods in transit
   *   return   → Dr inventory (source) / Cr goods in transit
   * A shelf move in one warehouse nets to zero → no entry.
   */
  private async postTransferGroup(
    trx: Knex.Transaction,
    rows: PostingMovementRow[],
    actorUserId: string,
  ): Promise<PostedEntryRef | null> {
    const first = rows[0];

    if (!first?.movement_group_id) {
      return null;
    }

    const keys = await this.inventoryKeysOf(
      trx,
      rows.map((row) => row.warehouse_id),
    );

    const totals = new Map<
      string,
      { key: MappingKey; branchId: string | null; amount: Decimal }
    >();

    for (const row of rows) {
      const key = keys.get(row.warehouse_id) ?? 'inventory';
      const id = `${key}|${row.branch_id ?? '-'}`;
      const current = totals.get(id) ?? {
        key,
        branchId: row.branch_id,
        amount: new Decimal(0),
      };

      current.amount = current.amount.plus(row.total_cost ?? 0);
      totals.set(id, current);
    }

    const lines: {
      account_id: string;
      branch_id: string | null;
      debit?: string;
      credit?: string;
    }[] = [];

    for (const total of totals.values()) {
      if (total.amount.isZero()) {
        continue;
      }

      const accountId = await this.mappingsService.resolveAccountId(
        total.key,
        total.branchId,
        trx,
      );

      lines.push(
        total.amount.gt(0)
          ? {
              account_id: accountId,
              branch_id: total.branchId,
              debit: total.amount.toFixed(4),
            }
          : {
              account_id: accountId,
              branch_id: total.branchId,
              credit: total.amount.abs().toFixed(4),
            },
      );
    }

    if (lines.length === 0) {
      return null;
    }

    const item = await trx<ItemLabelRow>('inv_items')
      .withSchema(APP_SCHEMA)
      .select('id', 'sku', 'name')
      .where({ id: first.item_id })
      .first();

    const entry = await this.postingService.postEntry(
      trx,
      {
        entry_date: await this.fiscalService.today(trx),
        entry_type: 'inventory',
        description:
          `${first.reversed_movement_id ? 'Reversal of ' : ''}` +
          'inventory transfer' +
          `${item ? ` — ${item.sku} ${item.name}` : ''}`,
        source_module: SOURCE_MODULE,
        source_event_id: first.movement_group_id,
        /* ACC-FX: stock costs are in the branch currency */
        amounts_in: 'branch_currency',
        lines,
      },
      actorUserId,
    );

    return { id: entry.id, entry_number: entry.entry_number };
  }

  /*
   * Stock account per warehouse: the in-transit system warehouse uses
   * inventory_in_transit, every other warehouse uses inventory.
   */
  private async inventoryKeysOf(
    trx: Knex.Transaction,
    warehouseIds: string[],
  ): Promise<Map<string, MappingKey>> {
    const rows = await trx<PostingWarehouseRow>('warehouses')
      .withSchema(APP_SCHEMA)
      .select('id', 'storage_kind')
      .whereIn('id', [...new Set(warehouseIds)]);

    return new Map<string, MappingKey>(
      rows.map((row): [string, MappingKey] => [
        row.id,
        row.storage_kind === 'in_transit'
          ? 'inventory_in_transit'
          : 'inventory',
      ]),
    );
  }

  /*
   * The journal entry of a movement group (for the movement response).
   */
  async findEntryForGroup(
    knex: Knex,
    movementGroupId: string | null,
  ): Promise<PostedEntryRef | null> {
    if (!movementGroupId) {
      return null;
    }

    const row = await knex<SourceEntryRow>('acc_journal_entries')
      .withSchema(APP_SCHEMA)
      .select('id', 'entry_number')
      .where({
        source_module: SOURCE_MODULE,
        source_event_id: movementGroupId,
      })
      .first();

    return row ? { id: row.id, entry_number: row.entry_number } : null;
  }

  private async resolveCounterAccount(
    trx: Knex.Transaction,
    movementType: string,
    counterKey: MappingKey,
    branchId: string | null,
    supplierId: string | null,
    actorUserId: string,
  ): Promise<string> {
    if (movementType === 'receive' && supplierId) {
      const supplier = await trx<SupplierAccountRow>('pur_suppliers')
        .withSchema(APP_SCHEMA)
        .select('id', 'name', 'payable_account_id')
        .where({ id: supplierId })
        .forUpdate()
        .first();

      if (supplier) {
        return this.supplierAccountsService.requireSupplierAccount(
          trx,
          supplier,
          actorUserId,
        );
      }
    }

    return this.mappingsService.resolveAccountId(counterKey, branchId, trx);
  }

  private async isOriginalPosted(
    trx: Knex.Transaction,
    originalMovementId: string,
  ): Promise<boolean> {
    const original = await trx<MovementGroupRow>('inv_stock_movements')
      .withSchema(APP_SCHEMA)
      .select('id', 'movement_group_id')
      .where({ id: originalMovementId })
      .first();

    return (
      (await this.findEntryForGroup(
        trx,
        original?.movement_group_id ?? null,
      )) !== null
    );
  }
}
