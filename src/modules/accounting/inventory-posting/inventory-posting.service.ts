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
import { RulePostingService } from '../posting-rules/rule-posting.service';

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
    private readonly rulePosting: RulePostingService,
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

    /* goods a customer sent back: Dr inventory / Cr cost of sales */
    let counter =
      first.movement_type === 'adjustment' && first.source_type === 'sal_return'
        ? 'cogs'
        : COUNTER_KEY[first.movement_type];

    /* free goods on a sales invoice: cost of sales or promotion expense */
    if (
      counter === 'cogs' &&
      (first.source_type === 'sal_free' ||
        (first.reversed_movement_id !== null &&
          (await this.sourceTypeOf(trx, first.reversed_movement_id)) ===
            'sal_free'))
    ) {
      const setting = await trx('sal_settings')
        .withSchema(APP_SCHEMA)
        .where({ id: 1 })
        .select('free_goods_cost_account')
        .first<{ free_goods_cost_account: string } | undefined>();

      if (setting?.free_goods_cost_account === 'promotion_expense') {
        counter = 'promotion_expense';
      }
    }

    /* QLT — staff meals / hospitality / complimentary have own accounts */
    if (counter === 'cogs') {
      const mealKey = await this.mealCounterKey(trx, first);

      if (mealKey) {
        counter = mealKey;
      }
    }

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
     * PUR — a return to a supplier is valued at the stock cost. The
     * input VAT of the part that was already invoiced goes in the SAME
     * entry: Dr supplier (cost + VAT) / Cr inventory (cost) / Cr input VAT.
     * Its reversal mirrors it.
     */
    const returnTax = isSupplierReturn
      ? ((await this.supplierReturnTax(trx, first)) ?? new Decimal(0))
      : new Decimal(0);
    const counterAmount = amount.plus(returnTax);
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

    if (returnTax.gt(0)) {
      const inputVatId = await this.mappingsService.resolveAccountId(
        'input_vat',
        bookId,
        trx,
      );

      lines.push(
        stockIn
          ? {
              account_id: inputVatId,
              branch_id: bookId,
              debit: returnTax.toFixed(4),
            }
          : {
              account_id: inputVatId,
              branch_id: bookId,
              credit: returnTax.toFixed(4),
            },
      );
    }

    const original = await this.originalEntryOf(
      trx,
      first.reversed_movement_id,
    );
    const entry = await this.postingService.postEntry(
      trx,
      {
        entry_date: await this.fiscalService.today(trx),
        entry_type: 'inventory',
        description: this.describe(
          first,
          first.movement_type,
          item,
          supplierId,
        ),
        source_module: SOURCE_MODULE,
        source_event_id: first.movement_group_id,
        reverses_entry_id: original?.id ?? null,
        /* ACC-FX: stock costs are in the branch currency */
        amounts_in: 'branch_currency',
        lines,
      },
      actorUserId,
    );

    await this.markOriginalReversed(trx, original, entry.id, actorUserId);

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

    /*
     * X1_REMAINING: a configurable posting rule (event trf.transfer, switch
     * glue_settings.posting_rules_enabled) may decide the accounts of a simple
     * movement group (one debit side, one credit side, equal value). The
     * sides may sit in different books: the posting engine splits the entry
     * per book and balances through the current accounts as it always did.
     * No matching rule = the fixed lines below.
     */
    const debitTotals = [...totals.values()].filter((t) => t.amount.gt(0));
    const creditTotals = [...totals.values()].filter((t) => t.amount.lt(0));

    if (
      debitTotals.length === 1 &&
      creditTotals.length === 1 &&
      debitTotals[0].amount.eq(creditTotals[0].amount.abs())
    ) {
      const debit = debitTotals[0];
      const credit = creditTotals[0];
      const value = debit.amount.toFixed(4);
      const byRule = await this.rulePosting.tryPostGroups(
        trx,
        {
          event_key: 'trf.transfer',
          rule_book_branch_id: debit.bookId,
          entry_date: await this.fiscalService.today(trx),
          entry_type: 'inventory',
          description: this.describe(first, 'transfer', item),
          source_module: SOURCE_MODULE,
          source_event_id: first.movement_group_id,
          context: {
            leg:
              debit.key === 'inventory_in_transit'
                ? 'issue'
                : credit.key === 'inventory_in_transit'
                  ? 'receipt'
                  : 'move',
            cross_book: debit.bookId !== credit.bookId,
            item_class: itemClass,
          },
          groups: [
            {
              amounts: { value, amount: value },
              default_book_id: debit.bookId,
              debit_book_id: debit.bookId,
              credit_book_id: credit.bookId,
            },
          ],
        },
        actorUserId,
      );

      if (byRule) return { id: byRule.id, entry_number: byRule.entry_number };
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

    const original = await this.originalEntryOf(
      trx,
      first.reversed_movement_id,
    );
    const entry = await this.postingService.postEntry(
      trx,
      {
        entry_date: await this.fiscalService.today(trx),
        entry_type: 'inventory',
        description: this.describe(first, 'transfer', item),
        source_module: SOURCE_MODULE,
        source_event_id: first.movement_group_id,
        reverses_entry_id: original?.id ?? null,
        /* ACC-FX: stock costs are in the branch currency */
        amounts_in: 'branch_currency',
        lines,
      },
      actorUserId,
    );

    await this.markOriginalReversed(trx, original, entry.id, actorUserId);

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
    supplierId: string | null = null,
  ): string {
    const labels: Record<string, string> = {
      receive: supplierId ? 'استلام من مورد' : 'رصيد افتتاحي',
      issue: 'صرف مخزون',
      transfer: 'تحويل مخزون',
      adjustment: 'تسوية مخزون',
      waste: 'هدر مخزون',
      count: 'جرد مخزون',
      production: 'إنتاج تحضيرات',
    };
    const label = labels[type] ?? `inventory ${type}`;

    return (
      `${row.reversed_movement_id ? 'عكس ' : ''}${label}` +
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
   * B1 — the entry of the movement a reversal undoes (so the two entries are
   * linked: reverses_entry_id on the new one, status reversed on the old one).
   */
  private async originalEntryOf(
    trx: Knex.Transaction,
    reversedMovementId: string | null,
  ): Promise<{ id: string; status: string } | null> {
    if (!reversedMovementId) {
      return null;
    }

    const movement = await trx<MovementGroupRow>('inv_stock_movements')
      .withSchema(APP_SCHEMA)
      .select('id', 'movement_group_id')
      .where({ id: reversedMovementId })
      .first();

    if (!movement?.movement_group_id) {
      return null;
    }

    const entry = await trx('acc_journal_entries')
      .withSchema(APP_SCHEMA)
      .where({
        source_module: SOURCE_MODULE,
        source_event_id: movement.movement_group_id,
      })
      .orderBy('entry_number', 'asc')
      .select<{ id: string; status: string }[]>('id', 'status')
      .first();

    return entry ?? null;
  }

  private async markOriginalReversed(
    trx: Knex.Transaction,
    original: { id: string; status: string } | null,
    reversalEntryId: string,
    actorUserId: string,
  ): Promise<void> {
    /* a group with several movements is reversed once per movement: the first one marks it */
    if (!original || original.status !== 'posted') {
      return;
    }

    await trx('acc_journal_entries')
      .withSchema(APP_SCHEMA)
      .where({ id: original.id, status: 'posted' })
      .update({
        status: 'reversed',
        reversed_by_entry_id: reversalEntryId,
        reversed_at: trx.fn.now(),
        reversed_by: actorUserId,
        reversal_reason: 'Inventory movement reversed',
        updated_at: trx.fn.now(),
        updated_by: actorUserId,
      });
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
   * The input VAT posted inside a supplier return's entry (the part of
   * the return that was already invoiced). A reversal of the return
   * reads the line through the original movement.
   */
  private async supplierReturnTax(
    trx: Knex.Transaction,
    first: PostingMovementRow,
  ): Promise<Decimal | null> {
    let row: { posted_tax: string } | undefined;

    if (first.source_type === 'pur_return' && first.source_ref_id) {
      row = await trx('pur_return_lines')
        .withSchema(APP_SCHEMA)
        .select('posted_tax')
        .where({ id: first.source_ref_id })
        .first<{ posted_tax: string } | undefined>();
    } else if (first.reversed_movement_id) {
      const original = await trx<MovementGroupRow>('inv_stock_movements')
        .withSchema(APP_SCHEMA)
        .select('id', 'movement_group_id')
        .where({ id: first.reversed_movement_id })
        .first();

      if (original?.movement_group_id) {
        row = await trx('pur_return_lines')
          .withSchema(APP_SCHEMA)
          .select('posted_tax')
          .where({ movement_group_id: original.movement_group_id })
          .first<{ posted_tax: string } | undefined>();
      }
    }

    return row ? new Decimal(row.posted_tax) : null;
  }

  private async mealCounterKey(
    trx: Knex.Transaction,
    first: PostingMovementRow,
  ): Promise<MappingKey | null> {
    let sourceType = first.source_type ?? null;
    let refId = first.source_ref_id ?? null;

    if (first.reversed_movement_id !== null) {
      const original = await trx('inv_stock_movements')
        .withSchema(APP_SCHEMA)
        .select('source_type', 'source_ref_id')
        .where({ id: first.reversed_movement_id })
        .first<
          | { source_type: string | null; source_ref_id: string | null }
          | undefined
        >();

      sourceType = original?.source_type ?? null;
      refId = original?.source_ref_id ?? null;
    }

    if (sourceType !== 'qlt_staff_meal' || !refId) {
      return null;
    }

    const meal = await trx('qlt_staff_meals')
      .withSchema(APP_SCHEMA)
      .select('kind')
      .where({ id: refId })
      .first<{ kind: string } | undefined>();
    const byKind: Record<string, MappingKey> = {
      staff_meal: 'staff_meals',
      hospitality: 'discount_hospitality',
      complimentary: 'promotion_expense',
    };

    return meal ? (byKind[meal.kind] ?? null) : null;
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
