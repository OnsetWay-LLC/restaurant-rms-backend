import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import {
  ACCOUNTING_CLASSES,
  COGS_KEY_BY_CLASS,
  INVENTORY_KEY_BY_CLASS,
} from '../accounting.constants';
import type { AccountingClass, MappingKey } from '../accounting.constants';
import { BooksService } from '../books/books.service';
import { FiscalService } from '../fiscal/fiscal.service';
import type { PostingLineInput } from '../journal-entries/journal-entries.types';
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
 * stock account). issue → cost of sales of the item's class; receive:
 * the supplier's account, or opening_balances when no supplier is sent
 * (opening stock).
 */
const COUNTER_KEY: Partial<Record<string, MappingKey | 'cogs'>> = {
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
 * ACC-ENT: the entry goes to the book of the warehouse's branch (a
 * restaurant-level warehouse → the mother; the transit warehouse →
 * the transfer's source). Stock moving between books is balanced
 * through the current accounts by the posting service. Stock / cost
 * accounts follow the item class (food / beverage / packaging).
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
    private readonly booksService: BooksService,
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

    const item = await trx<ItemLabelRow>('inv_items')
      .withSchema(APP_SCHEMA)
      .select('id', 'sku', 'name', 'accounting_class')
      .where({ id: first.item_id })
      .first();
    const itemClass = this.classOf(item);

    /*
     * TRF — stock moving between warehouses (source → in transit →
     * destination): stock account against stock account.
     */
    if (first.movement_type === 'transfer') {
      return this.postTransferGroup(trx, rows, item, itemClass, actorUserId);
    }

    const counter = COUNTER_KEY[first.movement_type];

    if (!counter) {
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

    const bookId = await this.bookOf(trx, first);
    const keys = await this.stockKeysOf(trx, [first.warehouse_id], itemClass);

    const inventoryAccountId = await this.mappingsService.resolveAccountId(
      keys.get(first.warehouse_id) ?? INVENTORY_KEY_BY_CLASS[itemClass],
      bookId,
      trx,
    );

    /*
     * PUR — an issue made by a return to a supplier is settled against
     * the supplier's account instead of cost of sales.
     */
    const isSupplierReturn =
      first.movement_type === 'issue' &&
      (first.source_type === 'pur_return' ||
        /* the reversal of such a return goes back to the supplier too */
        (first.reversed_movement_id !== null &&
          (await this.sourceTypeOf(trx, first.reversed_movement_id)) ===
            'pur_return'));

    const counterAccountId = await this.resolveCounterAccount(
      trx,
      first.movement_type,
      counter === 'cogs' ? COGS_KEY_BY_CLASS[itemClass] : counter,
      bookId,
      supplierId,
      actorUserId,
      isSupplierReturn,
    );

    const value = amount.toFixed(4);

    /*
     * PUR — a return to a supplier takes the stock out at the stock
     * cost, but the supplier owes back the price of the goods (the
     * receipt price on the return line). The difference is a valuation
     * variance on inventory_adjustment, never hidden inside the
     * supplier balance.
     */
    let counterAmount = amount;

    if (isSupplierReturn) {
      const owed = await this.supplierReturnValue(trx, first);

      if (owed && !owed.isZero()) counterAmount = owed;
    }

    const counterValue = counterAmount.toFixed(4);
    const lines: PostingLineInput[] = stockIn
      ? [
          { account_id: inventoryAccountId, branch_id: bookId, debit: value },
          {
            account_id: counterAccountId,
            branch_id: bookId,
            credit: counterValue,
          },
        ]
      : [
          {
            account_id: counterAccountId,
            branch_id: bookId,
            debit: counterValue,
          },
          { account_id: inventoryAccountId, branch_id: bookId, credit: value },
        ];
    const difference = counterAmount.minus(amount);

    if (!difference.isZero()) {
      const varianceAccountId = await this.mappingsService.resolveAccountId(
        'inventory_adjustment',
        bookId,
        trx,
      );
      /* stock in: counter is the credit side; stock out: the debit side */
      const varianceIsDebit = stockIn
        ? difference.greaterThan(0)
        : difference.lessThan(0);
      const varianceValue = difference.abs().toFixed(4);

      lines.push(
        varianceIsDebit
          ? {
              account_id: varianceAccountId,
              branch_id: bookId,
              debit: varianceValue,
            }
          : {
              account_id: varianceAccountId,
              branch_id: bookId,
              credit: varianceValue,
            },
      );
    }

    const entry = await this.postingService.postEntry(
      trx,
      {
        entry_date: await this.fiscalService.today(trx),
        entry_type: 'inventory',
        description: this.describe(first, first.movement_type, item),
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
   * TRF — one line per stock account + book, netted:
   *   issue    → Dr goods in transit   / Cr inventory (source)
   *   receipt  → Dr inventory (target) / Cr goods in transit
   *   return   → Dr inventory (source) / Cr goods in transit
   * A shelf move in one warehouse nets to zero → no entry. Different
   * books are balanced through the current accounts.
   */
  private async postTransferGroup(
    trx: Knex.Transaction,
    rows: PostingMovementRow[],
    item: ItemLabelRow | undefined,
    itemClass: AccountingClass,
    actorUserId: string,
  ): Promise<PostedEntryRef | null> {
    const first = rows[0];

    if (!first?.movement_group_id) {
      return null;
    }

    const keys = await this.stockKeysOf(
      trx,
      rows.map((row) => row.warehouse_id),
      itemClass,
    );

    const totals = new Map<
      string,
      { key: MappingKey; bookId: string; amount: Decimal }
    >();

    for (const row of rows) {
      const key =
        keys.get(row.warehouse_id) ?? INVENTORY_KEY_BY_CLASS[itemClass];
      const bookId = await this.bookOf(trx, row);
      const id = `${key}|${bookId}`;
      const current = totals.get(id) ?? {
        key,
        bookId,
        amount: new Decimal(0),
      };

      current.amount = current.amount.plus(row.total_cost ?? 0);
      totals.set(id, current);
    }

    const lines: PostingLineInput[] = [];

    for (const total of totals.values()) {
      if (total.amount.isZero()) {
        continue;
      }

      const accountId = await this.mappingsService.resolveAccountId(
        total.key,
        total.bookId,
        trx,
      );

      lines.push(
        total.amount.gt(0)
          ? {
              account_id: accountId,
              branch_id: total.bookId,
              debit: total.amount.toFixed(4),
            }
          : {
              account_id: accountId,
              branch_id: total.bookId,
              credit: total.amount.abs().toFixed(4),
            },
      );
    }

    if (lines.length === 0) {
      return null;
    }

    const entry = await this.postingService.postEntry(
      trx,
      {
        entry_date: await this.fiscalService.today(trx),
        entry_type: 'inventory',
        description: this.describe(first, 'transfer', item),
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
   * ACC-ENT — the book of a movement row.
   */
  private async bookOf(
    trx: Knex.Transaction,
    row: PostingMovementRow,
  ): Promise<string> {
    if (row.branch_id) return row.branch_id;

    if (row.source_type?.startsWith('trf_') && row.source_ref_id) {
      const transfer = await trx
        .from(`${APP_SCHEMA}.trf_vouchers as v`)
        .join(`${APP_SCHEMA}.trf_transfers as t`, 't.id', 'v.transfer_id')
        .select<{ source_branch_id: string | null }[]>('t.source_branch_id')
        .where('v.id', row.source_ref_id)
        .first();

      if (transfer?.source_branch_id) return transfer.source_branch_id;
    }

    return this.booksService.motherBranchId(trx);
  }

  private classOf(item: ItemLabelRow | undefined): AccountingClass {
    const value = item?.accounting_class;

    return (ACCOUNTING_CLASSES as readonly string[]).includes(value ?? '')
      ? (value as AccountingClass)
      : 'food';
  }

  private describe(
    row: PostingMovementRow,
    type: string,
    item: ItemLabelRow | undefined,
  ): string {
    return (
      `${row.reversed_movement_id ? 'Reversal of ' : ''}inventory ${type}` +
      `${item ? ` — ${item.sku} ${item.name}` : ''}`
    );
  }

  /*
   * Stock account per warehouse: the in-transit system warehouse uses
   * inventory_in_transit, every other warehouse the item class account.
   */
  private async stockKeysOf(
    trx: Knex.Transaction,
    warehouseIds: string[],
    itemClass: AccountingClass,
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
          : INVENTORY_KEY_BY_CLASS[itemClass],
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
      .orderBy('entry_number', 'asc')
      .first();

    return row ? { id: row.id, entry_number: row.entry_number } : null;
  }

  private async resolveCounterAccount(
    trx: Knex.Transaction,
    movementType: string,
    counterKey: MappingKey,
    bookId: string,
    supplierId: string | null,
    actorUserId: string,
    isSupplierReturn = false,
  ): Promise<string> {
    if ((movementType === 'receive' || isSupplierReturn) && supplierId) {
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
          bookId,
          actorUserId,
        );
      }
    }

    return this.mappingsService.resolveAccountId(counterKey, bookId, trx);
  }

  /*
   * The value the supplier owes back for a return line: its net amount
   * (quantity × receipt price). A reversal of the return reads the line
   * through the original movement.
   */
  private async supplierReturnValue(
    trx: Knex.Transaction,
    first: PostingMovementRow,
  ): Promise<Decimal | null> {
    let row: { net_amount: string } | undefined;

    if (first.source_type === 'pur_return' && first.source_ref_id) {
      row = await trx('pur_return_lines')
        .withSchema(APP_SCHEMA)
        .select('net_amount')
        .where({ id: first.source_ref_id })
        .first<{ net_amount: string } | undefined>();
    } else if (first.reversed_movement_id) {
      const original = await trx<MovementGroupRow>('inv_stock_movements')
        .withSchema(APP_SCHEMA)
        .select('id', 'movement_group_id')
        .where({ id: first.reversed_movement_id })
        .first();

      if (original?.movement_group_id) {
        row = await trx('pur_return_lines')
          .withSchema(APP_SCHEMA)
          .select('net_amount')
          .where({ movement_group_id: original.movement_group_id })
          .first<{ net_amount: string } | undefined>();
      }
    }

    return row ? new Decimal(row.net_amount) : null;
  }

  private async sourceTypeOf(
    trx: Knex.Transaction,
    movementId: string,
  ): Promise<string | null> {
    const row = await trx('inv_stock_movements')
      .withSchema(APP_SCHEMA)
      .select('source_type')
      .where({ id: movementId })
      .first<{ source_type: string | null } | undefined>();

    return row?.source_type ?? null;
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
