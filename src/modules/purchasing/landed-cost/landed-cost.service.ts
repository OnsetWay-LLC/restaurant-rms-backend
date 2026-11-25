import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import {
  COGS_KEY_BY_CLASS,
  INVENTORY_KEY_BY_CLASS,
} from '../../accounting/accounting.constants';
import type { AccountingClass } from '../../accounting/accounting.constants';
import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import { PurchaseEventsService } from '../common/document-events.service';
import { PurchaseNumbersService } from '../common/document-numbers.service';
import { MONEY_DP, PUR_SOURCE_MODULE } from '../common/purchasing.constants';

import type {
  CreateLandedCostDto,
  ListLandedCostsQueryDto,
  ReverseLandedCostDto,
  UpdateLandedCostDto,
} from './dto/landed-cost.dto';
import { allocateByWeight, splitStockShare } from './landed-cost.math';

const APP = 'app';
const fmt = (value: Decimal): string => value.toFixed(MONEY_DP);

interface LandedCostRow {
  id: string;
  landed_cost_number: string;
  branch_id: string;
  supplier_id: string | null;
  invoice_id: string | null;
  counter_account_id: string;
  cost_type: string;
  description: string;
  cost_date: string;
  reference: string | null;
  allocation_method: 'value' | 'qty' | 'weight';
  amount: string;
  status: 'draft' | 'posted' | 'reversed';
  journal_entry_id: string | null;
}

interface CandidateLine {
  id: string;
  receipt_id: string;
  item_id: string;
  movement_group_id: string | null;
  total_cost: string | null;
  base_qty: string;
  batch_no: string | null;
  accounting_class: string | null;
}

interface AllocationRow {
  id: string;
  receipt_line_id: string;
  item_id: string;
  allocated_amount: string;
  to_inventory: string;
  to_expense: string;
}

const CLASSES: AccountingClass[] = ['food', 'beverage', 'packaging'];
const classOf = (value: string | null): AccountingClass =>
  (CLASSES as string[]).includes(value ?? '')
    ? (value as AccountingClass)
    : 'food';

/*
 * FR-PUR-013 — landed cost: freight, customs, insurance… spread over the
 * lines of posted receipts so the stock value carries the true cost.
 *
 * Posting (one entry): Dr inventory (the part of the goods still in
 * stock) + Dr cost of sales (the part already used) / Cr the account the
 * cost was booked to. The item's moving-average cost and the batch unit
 * cost go up by the stock part. There is no price-variance entry.
 *
 * Approximation (disclosed): which units of an item are "still in stock"
 * is not tracked per receipt, so the stock part is
 * min(received, on hand) / received of the cost.
 */
@Injectable()
export class LandedCostService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly numbers: PurchaseNumbersService,
    private readonly events: PurchaseEventsService,
    private readonly postingService: PostingService,
    private readonly mappings: MappingsService,
    private readonly journalEntries: JournalEntriesService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ reads --------------------------- */

  async list(query: ListLandedCostsQueryDto, scope: DataScope) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const build = () => {
      const q = this.db()('pur_landed_costs as l').withSchema(APP);

      applyBranchScope(q, 'l.branch_id', scope);
      if (query.status) q.where('l.status', query.status);
      if (query.receipt_id) {
        q.whereExists(
          this.db()('pur_landed_cost_receipts as r')
            .withSchema(APP)
            .select(this.db().raw('1'))
            .whereRaw('r.landed_cost_id = l.id')
            .where('r.receipt_id', query.receipt_id),
        );
      }

      return q;
    };

    const [items, count] = await Promise.all([
      build()
        .select(
          'l.id',
          'l.landed_cost_number',
          'l.status',
          'l.cost_type',
          'l.description',
          this.db().raw('l.cost_date::text as cost_date'),
          'l.allocation_method',
          'l.amount',
          'l.branch_id',
        )
        .orderBy('l.created_at', 'desc')
        .limit(limit)
        .offset((page - 1) * limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return { items, total: Number(count?.count ?? 0), page, limit };
  }

  async get(id: string, scope: DataScope) {
    const row = await this.requireRow(this.db(), id);

    assertBranchInScope(scope, row.branch_id);

    const [receipts, allocations] = await Promise.all([
      this.db()('pur_landed_cost_receipts as lr')
        .withSchema(APP)
        .join('pur_goods_receipts as g', 'g.id', 'lr.receipt_id')
        .select(
          'g.id',
          'g.grn_number',
          this.db().raw('g.receipt_date::text as receipt_date'),
        )
        .where('lr.landed_cost_id', id),
      this.db()('pur_landed_cost_allocations as a')
        .withSchema(APP)
        .join('pur_goods_receipt_lines as l', 'l.id', 'a.receipt_line_id')
        .join('pur_goods_receipts as g', 'g.id', 'l.receipt_id')
        .leftJoin('inv_items as i', 'i.id', 'a.item_id')
        .select(
          'a.id',
          'a.receipt_line_id',
          'g.grn_number',
          'l.line_no',
          'a.item_id',
          'i.sku as item_sku',
          'i.name as item_name',
          'a.allocated_amount',
          'a.to_inventory',
          'a.to_expense',
        )
        .where('a.landed_cost_id', id)
        .orderBy(['g.grn_number', 'l.line_no']),
    ]);

    return { ...row, receipts, allocations };
  }

  /* ------------------------------ draft --------------------------- */

  async create(
    dto: CreateLandedCostDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);

    const id = await this.db().transaction(async (trx) => {
      await this.assertAccount(trx, dto.counter_account_id);

      if (dto.supplier_id) await this.assertSupplier(trx, dto.supplier_id);

      const number = await this.numbers.next(trx, 'landed_cost');
      const [row] = await trx('pur_landed_costs')
        .withSchema(APP)
        .insert({
          landed_cost_number: number,
          branch_id: dto.branch_id,
          supplier_id: dto.supplier_id ?? null,
          invoice_id: dto.invoice_id ?? null,
          counter_account_id: dto.counter_account_id,
          cost_type: dto.cost_type,
          description: dto.description.trim(),
          cost_date: dto.cost_date,
          reference: dto.reference?.trim() || null,
          allocation_method: dto.allocation_method,
          amount: new Decimal(dto.amount).toFixed(MONEY_DP),
          created_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');
      const landedId = row.id;

      await this.allocate(
        trx,
        landedId,
        dto.branch_id,
        dto.receipt_ids,
        dto.allocation_method,
        new Decimal(dto.amount),
      );
      await this.events.log(trx, {
        type: 'landed_cost',
        id: landedId,
        event: 'created',
        to: 'draft',
        actorUserId: user.claims.sub,
      });

      return landedId;
    });

    return this.get(id, scope);
  }

  async update(
    id: string,
    dto: UpdateLandedCostDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    await this.db().transaction(async (trx) => {
      const row = await this.lock(trx, id, scope, ['draft']);
      const data: Record<string, unknown> = {
        updated_at: new Date(),
        updated_by: user.claims.sub,
      };

      if (dto.counter_account_id) {
        await this.assertAccount(trx, dto.counter_account_id);
        data.counter_account_id = dto.counter_account_id;
      }
      if (dto.cost_type) data.cost_type = dto.cost_type;
      if (dto.description) data.description = dto.description.trim();
      if (dto.cost_date) data.cost_date = dto.cost_date;
      if (dto.reference !== undefined)
        data.reference = dto.reference.trim() || null;
      if (dto.allocation_method) data.allocation_method = dto.allocation_method;
      if (dto.amount !== undefined)
        data.amount = new Decimal(dto.amount).toFixed(MONEY_DP);

      await trx('pur_landed_costs').withSchema(APP).where({ id }).update(data);

      if (
        dto.receipt_ids ||
        dto.allocation_method ||
        dto.amount !== undefined
      ) {
        const receiptIds =
          dto.receipt_ids ??
          (
            (await trx('pur_landed_cost_receipts')
              .withSchema(APP)
              .select('receipt_id')
              .where({ landed_cost_id: id })) as { receipt_id: string }[]
          ).map((r) => r.receipt_id);

        await this.allocate(
          trx,
          id,
          row.branch_id,
          receiptIds,
          dto.allocation_method ?? row.allocation_method,
          new Decimal(dto.amount ?? row.amount),
        );
      }

      await this.events.log(trx, {
        type: 'landed_cost',
        id,
        event: 'updated',
        actorUserId: user.claims.sub,
      });
    });

    return this.get(id, scope);
  }

  async remove(id: string, scope: DataScope) {
    await this.db().transaction(async (trx) => {
      await this.lock(trx, id, scope, ['draft']);
      await trx('pur_document_events')
        .withSchema(APP)
        .where({ document_type: 'landed_cost', document_id: id })
        .delete();
      await trx('pur_landed_costs').withSchema(APP).where({ id }).delete();
    });

    return { deleted: true };
  }

  /* ------------------------------ post ---------------------------- */

  async post(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    const actorUserId = user.claims.sub;

    await this.db().transaction(async (trx) => {
      const row = await this.lock(trx, id, scope, ['draft']);
      const allocations = (await trx('pur_landed_cost_allocations')
        .withSchema(APP)
        .where({ landed_cost_id: id })) as AllocationRow[];

      if (allocations.length === 0) {
        throw new UnprocessableEntityException({
          code: 'NOTHING_TO_ALLOCATE',
          message:
            'The selected receipts have no stocked lines to carry this cost.',
        });
      }

      const lines = await this.candidateLines(
        trx,
        allocations.map((a) => a.receipt_line_id),
      );
      const lineById = new Map(lines.map((l) => [l.id, l]));

      /* per item: stock now and what the receipts brought in */
      const byItem = new Map<string, AllocationRow[]>();

      for (const a of allocations) {
        byItem.set(a.item_id, [...(byItem.get(a.item_id) ?? []), a]);
      }

      const inventoryTotal = new Map<AccountingClass, Decimal>();
      const expenseTotal = new Map<AccountingClass, Decimal>();

      for (const [itemId, rows] of byItem) {
        const onHand = new Decimal(await this.onHand(trx, itemId));
        const item = (await trx('inv_items')
          .withSchema(APP)
          .select('id', 'moving_avg_cost', 'accounting_class')
          .where({ id: itemId })
          .forUpdate()
          .first()) as {
          id: string;
          moving_avg_cost: string;
          accounting_class: string | null;
        };
        const cls = classOf(item.accounting_class);
        const received = rows.reduce(
          (sum, a) => sum.plus(lineById.get(a.receipt_line_id)?.base_qty ?? 0),
          new Decimal(0),
        );
        const allocated = rows.reduce(
          (sum, a) => sum.plus(a.allocated_amount),
          new Decimal(0),
        );
        const split = splitStockShare(allocated, received, onHand);
        let assignedInv = new Decimal(0);

        for (const [index, a] of rows.entries()) {
          const isLast = index === rows.length - 1;
          const share = allocated.isZero()
            ? new Decimal(0)
            : new Decimal(a.allocated_amount).dividedBy(allocated);
          const inv = isLast
            ? split.toInventory.minus(assignedInv)
            : split.toInventory
                .times(share)
                .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
          const exp = new Decimal(a.allocated_amount).minus(inv);

          assignedInv = assignedInv.plus(inv);
          await trx('pur_landed_cost_allocations')
            .withSchema(APP)
            .where({ id: a.id })
            .update({ to_inventory: fmt(inv), to_expense: fmt(exp) });
          await trx.raw(
            `UPDATE ${APP}.pur_goods_receipt_lines
                SET landed_cost_total = landed_cost_total + ?::numeric
              WHERE id = ?`,
            [a.allocated_amount, a.receipt_line_id],
          );
          await this.upliftBatch(
            trx,
            lineById.get(a.receipt_line_id),
            itemId,
            inv,
            +1,
          );
        }

        if (split.toInventory.gt(0) && onHand.gt(0)) {
          await trx('inv_items')
            .withSchema(APP)
            .where({ id: itemId })
            .update({
              moving_avg_cost: new Decimal(item.moving_avg_cost)
                .plus(split.toInventory.dividedBy(onHand))
                .toFixed(4),
              updated_at: trx.fn.now(),
            });
        }

        this.add(inventoryTotal, cls, split.toInventory);
        this.add(expenseTotal, cls, split.toExpense);
      }

      const description =
        `${row.landed_cost_number} — ${row.cost_type}: ${row.description}`.slice(
          0,
          300,
        );
      const bookId = row.branch_id;
      const lines2: {
        account_id: string;
        branch_id: string;
        debit?: string;
        credit?: string;
        description: string;
      }[] = [];

      for (const cls of CLASSES) {
        const inv = inventoryTotal.get(cls);
        const exp = expenseTotal.get(cls);

        if (inv?.gt(0)) {
          lines2.push({
            account_id: await this.mappings.resolveAccountId(
              INVENTORY_KEY_BY_CLASS[cls],
              bookId,
              trx,
            ),
            branch_id: bookId,
            debit: fmt(inv),
            description,
          });
        }

        if (exp?.gt(0)) {
          lines2.push({
            account_id: await this.mappings.resolveAccountId(
              COGS_KEY_BY_CLASS[cls],
              bookId,
              trx,
            ),
            branch_id: bookId,
            debit: fmt(exp),
            description,
          });
        }
      }

      lines2.push({
        account_id: row.counter_account_id,
        branch_id: bookId,
        credit: row.amount,
        description,
      });

      const entry = await this.postingService.postEntry(
        trx,
        {
          entry_date: String(row.cost_date).slice(0, 10),
          entry_type: 'purchase',
          description,
          source_module: PUR_SOURCE_MODULE,
          source_event_id: id,
          amounts_in: 'branch_currency',
          lines: lines2,
        },
        actorUserId,
      );

      await trx('pur_landed_costs').withSchema(APP).where({ id }).update({
        status: 'posted',
        journal_entry_id: entry.id,
        posted_at: new Date(),
        posted_by: actorUserId,
        updated_at: new Date(),
      });
      await this.events.log(trx, {
        type: 'landed_cost',
        id,
        event: 'posted',
        from: 'draft',
        to: 'posted',
        actorUserId,
      });
    });

    return this.get(id, scope);
  }

  /* ------------------------------ reverse ------------------------- */

  async reverse(
    id: string,
    dto: ReverseLandedCostDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const actorUserId = user.claims.sub;
    const before = await this.requireRow(this.db(), id);

    assertBranchInScope(scope, before.branch_id);

    if (before.status !== 'posted') {
      throw new ConflictException({
        code: 'LANDED_COST_NOT_POSTED',
        message: `The landed cost is ${before.status}; only a posted one can be reversed.`,
      });
    }

    if (before.journal_entry_id) {
      await this.journalEntries.reverseEntry(
        before.journal_entry_id,
        {
          reason: `Reversal of ${before.landed_cost_number}: ${dto.reason.trim()}`,
        },
        user,
      );
    }

    await this.db().transaction(async (trx) => {
      await this.lock(trx, id, scope, ['posted']);

      const allocations = (await trx('pur_landed_cost_allocations')
        .withSchema(APP)
        .where({ landed_cost_id: id })) as AllocationRow[];
      const lines = await this.candidateLines(
        trx,
        allocations.map((a) => a.receipt_line_id),
      );
      const lineById = new Map(lines.map((l) => [l.id, l]));
      const byItem = new Map<string, AllocationRow[]>();

      for (const a of allocations) {
        byItem.set(a.item_id, [...(byItem.get(a.item_id) ?? []), a]);
      }

      for (const [itemId, rows] of byItem) {
        const onHand = new Decimal(await this.onHand(trx, itemId));
        const item = (await trx('inv_items')
          .withSchema(APP)
          .select('moving_avg_cost')
          .where({ id: itemId })
          .forUpdate()
          .first()) as { moving_avg_cost: string };
        const inv = rows.reduce(
          (sum, a) => sum.plus(a.to_inventory),
          new Decimal(0),
        );

        if (inv.gt(0) && onHand.gt(0)) {
          await trx('inv_items')
            .withSchema(APP)
            .where({ id: itemId })
            .update({
              moving_avg_cost: Decimal.max(
                0,
                new Decimal(item.moving_avg_cost).minus(inv.dividedBy(onHand)),
              ).toFixed(4),
              updated_at: trx.fn.now(),
            });
        }

        for (const a of rows) {
          await trx.raw(
            `UPDATE ${APP}.pur_goods_receipt_lines
                SET landed_cost_total = GREATEST(landed_cost_total - ?::numeric, 0)
              WHERE id = ?`,
            [a.allocated_amount, a.receipt_line_id],
          );
          await this.upliftBatch(
            trx,
            lineById.get(a.receipt_line_id),
            itemId,
            new Decimal(a.to_inventory),
            -1,
          );
        }
      }

      await trx('pur_landed_costs').withSchema(APP).where({ id }).update({
        status: 'reversed',
        reversed_at: new Date(),
        reversed_by: actorUserId,
        reverse_reason: dto.reason.trim(),
        updated_at: new Date(),
      });
      await this.events.log(trx, {
        type: 'landed_cost',
        id,
        event: 'reversed',
        from: 'posted',
        to: 'reversed',
        note: dto.reason,
        actorUserId,
      });
    });

    return this.get(id, scope);
  }

  /* ------------------------------ helpers ------------------------- */

  private add(
    map: Map<AccountingClass, Decimal>,
    cls: AccountingClass,
    value: Decimal,
  ): Map<AccountingClass, Decimal> {
    map.set(cls, (map.get(cls) ?? new Decimal(0)).plus(value));

    return map;
  }

  /* the batch of a receipt line gets (or loses) its share of the cost per unit */
  private async upliftBatch(
    trx: Knex.Transaction,
    line: CandidateLine | undefined,
    itemId: string,
    amount: Decimal,
    sign: 1 | -1,
  ): Promise<void> {
    if (!line?.batch_no || amount.isZero()) return;

    const qty = new Decimal(line.base_qty);

    if (qty.lte(0)) return;

    const perUnit = amount.dividedBy(qty).times(sign);

    await trx.raw(
      `UPDATE ${APP}.inv_batches
          SET unit_cost = GREATEST(unit_cost + ?::numeric, 0)
        WHERE item_id = ? AND batch_no = ? AND unit_cost IS NOT NULL`,
      [perUnit.toFixed(6), itemId, line.batch_no],
    );
  }

  private async onHand(trx: Knex.Transaction, itemId: string): Promise<string> {
    const rows = await trx('inv_stock_movements')
      .withSchema(APP)
      .where({ item_id: itemId })
      .sum<{ qty: string | null }[]>('qty_signed as qty');

    return rows[0]?.qty ?? '0';
  }

  /*
   * The stocked lines of the receipts with their base quantity (from the
   * stock movements) — what the cost can be spread over.
   */
  private async candidateLines(
    db: Knex | Knex.Transaction,
    lineIds: string[],
  ): Promise<CandidateLine[]> {
    if (lineIds.length === 0) return [];

    const result = await db.raw<{ rows: CandidateLine[] }>(
      `SELECT l.id, l.receipt_id, l.item_id, l.movement_group_id, l.total_cost::text AS total_cost,
              l.batch_no, i.accounting_class,
              COALESCE((SELECT SUM(m.qty_signed) FROM ${APP}.inv_stock_movements m
                         WHERE m.movement_group_id = l.movement_group_id AND m.qty_signed > 0), 0)::text AS base_qty
         FROM ${APP}.pur_goods_receipt_lines l
         LEFT JOIN ${APP}.inv_items i ON i.id = l.item_id
        WHERE l.id = ANY(?::uuid[])`,
      [lineIds],
    );

    return result.rows;
  }

  private async allocate(
    trx: Knex.Transaction,
    landedId: string,
    branchId: string,
    receiptIds: string[],
    method: 'value' | 'qty' | 'weight',
    amount: Decimal,
  ): Promise<void> {
    const unique = [...new Set(receiptIds)];
    const receipts = (await trx('pur_goods_receipts')
      .withSchema(APP)
      .select('id', 'status', 'branch_id', 'grn_number')
      .whereIn('id', unique)) as {
      id: string;
      status: string;
      branch_id: string;
      grn_number: string;
    }[];

    if (receipts.length !== unique.length) {
      throw new UnprocessableEntityException({
        code: 'RECEIPT_NOT_FOUND',
        message: 'One of the receipts does not exist.',
      });
    }

    for (const receipt of receipts) {
      if (receipt.status !== 'posted' || receipt.branch_id !== branchId) {
        throw new UnprocessableEntityException({
          code: 'RECEIPT_NOT_ELIGIBLE',
          message: `Receipt ${receipt.grn_number} must be posted and belong to the same branch.`,
          receipt_id: receipt.id,
        });
      }
    }

    const lineRows = (await trx('pur_goods_receipt_lines')
      .withSchema(APP)
      .select('id')
      .whereIn('receipt_id', unique)
      .where('qty_received', '>', 0)) as { id: string }[];
    const lines = await this.candidateLines(
      trx,
      lineRows.map((l) => l.id),
    );
    const eligible = lines.filter(
      (l) => l.movement_group_id && new Decimal(l.base_qty).gt(0),
    );
    /* FR-PUR-013 — by weight: base quantity x the kg per base unit of the item */
    const itemWeights = new Map<string, Decimal>();

    if (method === 'weight') {
      const itemIds = [...new Set(eligible.map((l) => l.item_id))];
      const found = await trx('pur_item_weights')
        .withSchema(APP)
        .whereIn('item_id', itemIds)
        .select<{ item_id: string; weight_per_base_unit: string }[]>(
          'item_id',
          'weight_per_base_unit',
        );

      for (const row of found) {
        itemWeights.set(row.item_id, new Decimal(row.weight_per_base_unit));
      }

      const missing = itemIds.filter((itemId) => !itemWeights.has(itemId));

      if (missing.length > 0) {
        throw new UnprocessableEntityException({
          code: 'ITEM_WEIGHT_MISSING',
          message:
            'Set the weight of every item on the receipts before allocating by weight.',
          item_ids: missing,
        });
      }
    }

    const weights = eligible.map((l) => ({
      id: l.id,
      weight:
        method === 'value'
          ? new Decimal(l.total_cost ?? 0)
          : method === 'qty'
            ? new Decimal(l.base_qty)
            : new Decimal(l.base_qty).times(
                itemWeights.get(l.item_id) ?? new Decimal(0),
              ),
    }));

    if (weights.every((w) => w.weight.lte(0))) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_ALLOCATE',
        message:
          'The selected receipts have no stocked lines to carry this cost.',
      });
    }

    const parts = allocateByWeight(
      amount,
      weights.filter((w) => w.weight.gt(0)),
    );

    await trx('pur_landed_cost_receipts')
      .withSchema(APP)
      .where({ landed_cost_id: landedId })
      .delete();
    await trx('pur_landed_cost_allocations')
      .withSchema(APP)
      .where({ landed_cost_id: landedId })
      .delete();
    await trx('pur_landed_cost_receipts')
      .withSchema(APP)
      .insert(
        unique.map((receipt_id) => ({ landed_cost_id: landedId, receipt_id })),
      );
    await trx('pur_landed_cost_allocations')
      .withSchema(APP)
      .insert(
        eligible
          .filter((l) => parts.has(l.id))
          .map((l) => ({
            landed_cost_id: landedId,
            receipt_line_id: l.id,
            item_id: l.item_id,
            allocated_amount: fmt(parts.get(l.id) as Decimal),
          })),
      );
  }

  private async lock(
    trx: Knex.Transaction,
    id: string,
    scope: DataScope,
    statuses: string[],
  ): Promise<LandedCostRow> {
    const row = (await trx('pur_landed_costs')
      .withSchema(APP)
      .select('*', trx.raw('cost_date::text as cost_date'))
      .where({ id })
      .forUpdate()
      .first()) as LandedCostRow | undefined;

    if (!row) {
      throw new NotFoundException({
        code: 'LANDED_COST_NOT_FOUND',
        message: 'Landed cost was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    if (!statuses.includes(row.status)) {
      throw new ConflictException({
        code: 'LANDED_COST_STATE',
        message: `The landed cost is ${row.status}; this action needs ${statuses.join(' / ')}.`,
        status: row.status,
      });
    }

    return row;
  }

  private async requireRow(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<LandedCostRow> {
    const row = (await db('pur_landed_costs')
      .withSchema(APP)
      .select('*', db.raw('cost_date::text as cost_date'))
      .where({ id })
      .first()) as LandedCostRow | undefined;

    if (!row) {
      throw new NotFoundException({
        code: 'LANDED_COST_NOT_FOUND',
        message: 'Landed cost was not found.',
      });
    }

    return row;
  }

  private async assertAccount(db: Knex | Knex.Transaction, id: string) {
    const row = await db('acc_accounts')
      .withSchema(APP)
      .select('id')
      .where({ id })
      .first<{ id: string } | undefined>();

    if (!row) {
      throw new UnprocessableEntityException({
        code: 'ACCOUNT_NOT_FOUND',
        message: 'The counter account does not exist.',
      });
    }
  }

  private async assertSupplier(db: Knex | Knex.Transaction, id: string) {
    const row = await db('pur_suppliers')
      .withSchema(APP)
      .select('id')
      .where({ id })
      .first<{ id: string } | undefined>();

    if (!row) {
      throw new UnprocessableEntityException({
        code: 'SUPPLIER_NOT_FOUND',
        message: 'Supplier was not found.',
      });
    }
  }
}
