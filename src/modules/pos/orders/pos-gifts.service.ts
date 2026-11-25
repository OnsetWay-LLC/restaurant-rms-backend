import { Injectable, Logger } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import {
  ACCOUNTING_CLASSES,
  COGS_KEY_BY_CLASS,
} from '../../accounting/accounting.constants';
import type { AccountingClass } from '../../accounting/accounting.constants';
import { FiscalService } from '../../accounting/fiscal/fiscal.service';
import type { PostingLineInput } from '../../accounting/journal-entries/journal-entries.types';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import type { BranchMenuItem } from '../../menu/menu-combos.types';
import type { SalesChannel } from '../../menu/menu-config.types';
import type { GiftWant } from '../../promotions/prm-gifts.types';
import type { ComputeTaxDto } from '../../tax/dto/compute.dto';
import { TaxEngineService } from '../../tax/tax-engine.service';

import { PosMenuService } from './pos-menu.service';

const APP = 'app';

const round4 = (value: Decimal): Decimal =>
  value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

interface OrderHead {
  id: string;
  branch_id: string;
  order_type: string;
  business_date: string;
  daily_no: number;
}

interface GiftRow {
  id: string;
  line_id: string;
  promotion_id: string;
  promotion_code: string;
  item_id: string;
  quantity: string;
  full_unit_price: string;
  tax_policy: string;
  status: string;
  post_seq: number;
  cost_amount: string | null;
  tax_amount: string | null;
  cost_by_class: Record<string, string> | null;
  journal_entry_id: string | null;
  line_status: string | null;
  kitchen_status: string | null;
}

export interface GiftResult {
  added: number;
  updated: number;
  removed: number;
}

/*
 * FR-PRM-010 - a free gift is a REAL order line (unit price 0) so the kitchen
 * ticket and the stock movement (made when the line is sent, like any line)
 * see it. prm_gift_lines ties the line to the promotion and carries what the
 * accounting needs:
 *
 *   - invoice (postFinal): the cost of the stock issued for the line moves from
 *     cost of sales to PROMOTION EXPENSE (Dr promotion_expense / Cr cogs_<class>);
 *     the tax policy of prm_settings.free_item_tax_policy adds the output tax
 *     the restaurant owes on the gift: zero_rated_gift none, tax_on_cost the item's
 *     tax on the cost, tax_on_full_price the item's tax on the menu price
 *     (Dr promotion_expense / Cr vat_payable). The customer's bill is not changed.
 *   - reverse: the entry is reversed and the row goes back to 'pending'.
 */
@Injectable()
export class PosGiftsService {
  private readonly logger = new Logger(PosGiftsService.name);

  constructor(
    private readonly menu: PosMenuService,
    private readonly taxEngine: TaxEngineService,
    private readonly posting: PostingService,
    private readonly mappings: MappingsService,
    private readonly fiscal: FiscalService,
  ) {}

  private async head(
    trx: Knex.Transaction,
    orderId: string,
  ): Promise<OrderHead | undefined> {
    return trx('pos_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<OrderHead[]>(
        'id',
        'branch_id',
        'order_type',
        'business_date',
        'daily_no',
      )
      .first();
  }

  private async rows(
    trx: Knex.Transaction,
    orderId: string,
    statuses: string[],
  ): Promise<GiftRow[]> {
    return trx('prm_gift_lines as g')
      .withSchema(APP)
      .leftJoin('pos_order_lines as l', 'l.id', 'g.line_id')
      .where('g.order_id', orderId)
      .whereIn('g.status', statuses)
      .orderBy('g.created_at')
      .forUpdate('g')
      .select<GiftRow[]>(
        'g.id',
        'g.line_id',
        'g.promotion_id',
        'g.promotion_code',
        'g.item_id',
        'g.quantity',
        'g.full_unit_price',
        'g.tax_policy',
        'g.status',
        'g.post_seq',
        'g.cost_amount',
        'g.tax_amount',
        'g.cost_by_class',
        'g.journal_entry_id',
        'l.status as line_status',
        'l.kitchen_status as kitchen_status',
      );
  }

  /*
   * Brings the gift lines of the order in line with what the promotions want now
   * (called from the order lock, in a savepoint). A gift the cashier removed by hand
   * ('declined') is not added again; a gift whose line already went to the kitchen is kept.
   */
  async reconcile(
    trx: Knex.Transaction,
    orderId: string,
    userId: string,
    wants: GiftWant[],
  ): Promise<GiftResult> {
    const order = await this.head(trx, orderId);
    const result: GiftResult = { added: 0, updated: 0, removed: 0 };

    if (!order) return result;

    const existing = await this.rows(trx, orderId, ['pending', 'declined']);

    for (const row of existing) {
      if (row.status === 'pending' && row.line_status !== 'active') {
        await trx('prm_gift_lines')
          .withSchema(APP)
          .where({ id: row.id })
          .update({ status: 'declined', updated_at: new Date() });
        row.status = 'declined';
      }
    }

    const keyOf = (promotionId: string, itemId: string): string =>
      `${promotionId}|${itemId}`;
    const declined = new Set(
      existing
        .filter((r) => r.status === 'declined')
        .map((r) => keyOf(r.promotion_id, r.item_id)),
    );
    const active = new Map(
      existing
        .filter((r) => r.status === 'pending')
        .map((r) => [keyOf(r.promotion_id, r.item_id), r]),
    );
    const wanted = new Set<string>();
    const policy = await this.taxPolicy(trx);

    for (const want of wants) {
      const key = keyOf(want.promotion_id, want.item_id);

      wanted.add(key);

      if (declined.has(key)) continue;

      const row = active.get(key);

      if (row) {
        if (
          Number(row.quantity) !== want.quantity &&
          row.kitchen_status === 'pending'
        ) {
          await trx('pos_order_lines')
            .withSchema(APP)
            .where({ id: row.line_id })
            .update({ quantity: want.quantity, updated_at: new Date() });
          await trx('prm_gift_lines')
            .withSchema(APP)
            .where({ id: row.id })
            .update({ quantity: want.quantity, updated_at: new Date() });
          result.updated += 1;
        }

        continue;
      }

      if (await this.addLine(trx, order, userId, want, policy))
        result.added += 1;
    }

    for (const [key, row] of active) {
      if (wanted.has(key) || row.kitchen_status !== 'pending') continue;

      await this.dropLine(trx, row, userId, 'promotion_no_longer_applies');
      result.removed += 1;
    }

    return result;
  }

  private async taxPolicy(trx: Knex.Transaction): Promise<string> {
    const row = await trx('prm_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<{ free_item_tax_policy: string }[]>('free_item_tax_policy')
      .first();

    return row?.free_item_tax_policy ?? 'zero_rated_gift';
  }

  private async addLine(
    trx: Knex.Transaction,
    order: OrderHead,
    userId: string,
    want: GiftWant,
    policy: string,
  ): Promise<boolean> {
    let item: BranchMenuItem;

    try {
      item = (
        await this.menu.item(
          order.branch_id,
          order.order_type as SalesChannel,
          want.item_id,
        )
      ).item;
    } catch (error) {
      this.logger.warn(
        `Gift item ${want.item_id} is not on the menu of the order ${order.id}: ${String(error)}`,
      );

      return false;
    }

    if (!item.available) {
      this.logger.warn(
        `Gift item ${want.item_id} is not available now (order ${order.id}).`,
      );

      return false;
    }

    const last = await trx('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: order.id })
      .max<{ max: number | null }>('line_no as max')
      .first();
    const [line] = await trx('pos_order_lines')
      .withSchema(APP)
      .insert({
        order_id: order.id,
        line_no: (last?.max ?? 0) + 1,
        item_id: item.id,
        name: item.name,
        names: JSON.stringify(item.names ?? null),
        sku: item.sku,
        quantity: want.quantity,
        unit_price: 0,
        modifiers_total: 0,
        price_source: 'promotion_gift',
        tax_group_code: item.tax_group_code,
        course: 1,
        notes: `Free gift - ${want.promotion_code}`,
        created_by: userId,
      })
      .returning<{ id: string }[]>('id');

    await trx('prm_gift_lines')
      .withSchema(APP)
      .insert({
        order_id: order.id,
        line_id: line.id,
        promotion_id: want.promotion_id,
        promotion_code: want.promotion_code,
        item_id: item.id,
        quantity: want.quantity,
        full_unit_price: new Decimal(item.price ?? want.unit_price).toFixed(4),
        tax_policy: policy,
        status: 'pending',
        created_by: userId,
      });

    return true;
  }

  private async dropLine(
    trx: Knex.Transaction,
    row: GiftRow,
    userId: string,
    reason: string,
  ): Promise<void> {
    await trx('pos_order_lines')
      .withSchema(APP)
      .where({ id: row.line_id, status: 'active', kitchen_status: 'pending' })
      .update({
        status: 'removed',
        removed_by: userId,
        removed_at: new Date(),
        remove_reason: reason,
        updated_at: new Date(),
      });
    await trx('prm_gift_lines')
      .withSchema(APP)
      .where({ id: row.id })
      .update({ status: 'removed', updated_at: new Date() });
  }

  /* what the stock issued for the line cost, per accounting class of the ingredient */
  private async costByClass(
    trx: Knex.Transaction,
    lineId: string,
  ): Promise<Map<AccountingClass, Decimal>> {
    const rows = await trx('pos_line_stock_movements as m')
      .withSchema(APP)
      .join('inv_items as i', 'i.id', 'm.inventory_item_id')
      .where('m.line_id', lineId)
      .whereNull('m.reversed_at')
      .groupBy('i.accounting_class')
      .select<{ accounting_class: string | null; cost: string | null }[]>(
        'i.accounting_class',
        trx.raw('sum(m.total_cost)::text as cost'),
      );
    const out = new Map<AccountingClass, Decimal>();

    for (const row of rows) {
      const cls =
        ACCOUNTING_CLASSES.find((c) => c === row.accounting_class) ?? 'food';
      const amount = new Decimal(row.cost ?? 0);

      if (amount.gt(0))
        out.set(cls, (out.get(cls) ?? new Decimal(0)).plus(amount));
    }

    return out;
  }

  /* tax the restaurant owes on the gift, by the tax policy (0 for zero_rated_gift) */
  private async giftTax(
    order: OrderHead,
    userId: string,
    row: GiftRow,
    cost: Decimal,
  ): Promise<Decimal> {
    if (row.tax_policy === 'zero_rated_gift') return new Decimal(0);

    const basis =
      row.tax_policy === 'tax_on_cost'
        ? cost
        : new Decimal(row.full_unit_price).times(row.quantity);

    if (!basis.gt(0)) return new Decimal(0);

    const request = {
      branch_id: order.branch_id,
      channel: order.order_type,
      lines: [
        {
          line_no: 1,
          item_id: row.item_id,
          quantity: 1,
          unit_price: round4(basis).toNumber(),
          discount_amount: 0,
        },
      ],
    } as ComputeTaxDto;
    const result = await this.taxEngine.compute(request, userId, {
      preview: true,
    });

    return new Decimal(result.lines[0]?.sales_tax_amount ?? 0);
  }

  /*
   * Invoice time (the stock of a sent line is issued by now): the promotion expense
   * entry of every pending gift. Idempotent per (gift row, post_seq).
   */
  async postFinal(
    trx: Knex.Transaction,
    orderId: string,
    userId: string,
  ): Promise<number> {
    const order = await this.head(trx, orderId);

    if (!order) return 0;

    const rows = await this.rows(trx, orderId, ['pending']);
    const accountingOn =
      (await this.fiscal.getSettingsRow(trx)).fiscal_year_start_month !== null;
    let posted = 0;

    for (const row of rows) {
      if (row.line_status !== 'active') {
        await trx('prm_gift_lines')
          .withSchema(APP)
          .where({ id: row.id })
          .update({ status: 'declined', updated_at: new Date() });
        continue;
      }

      const byClass = await this.costByClass(trx, row.line_id);
      const cost = [...byClass.values()].reduce(
        (s, v) => s.plus(v),
        new Decimal(0),
      );
      const tax = round4(await this.giftTax(order, userId, row, cost));
      let entryId: string | null = null;

      if (accountingOn && (cost.gt(0) || tax.gt(0))) {
        const description = `Free gift ${row.promotion_code} - order ${String(order.daily_no)}`;
        const lines: PostingLineInput[] = [
          {
            account_id: await this.mappings.resolveAccountId(
              'promotion_expense',
              order.branch_id,
              trx,
            ),
            branch_id: order.branch_id,
            debit: round4(cost.plus(tax)).toFixed(4),
            description,
          },
        ];

        for (const [cls, amount] of byClass) {
          lines.push({
            account_id: await this.mappings.resolveAccountId(
              COGS_KEY_BY_CLASS[cls],
              order.branch_id,
              trx,
            ),
            branch_id: order.branch_id,
            credit: round4(amount).toFixed(4),
            description,
          });
        }

        if (tax.gt(0)) {
          lines.push({
            account_id: await this.mappings.resolveAccountId(
              'vat_payable',
              order.branch_id,
              trx,
            ),
            branch_id: order.branch_id,
            credit: tax.toFixed(4),
            description,
          });
        }

        const entry = await this.posting.postEntry(
          trx,
          {
            entry_date: order.business_date,
            entry_type: 'manual',
            description,
            source_module: 'PRM',
            source_event_id: `gift:${row.id}:${String(row.post_seq)}`,
            amounts_in: 'branch_currency',
            lines,
          },
          userId,
        );

        entryId = entry.id;
      }

      await trx('prm_gift_lines')
        .withSchema(APP)
        .where({ id: row.id })
        .update({
          status: 'committed',
          cost_amount: cost.toFixed(4),
          tax_amount: tax.toFixed(4),
          cost_by_class: JSON.stringify(
            Object.fromEntries([...byClass].map(([k, v]) => [k, v.toFixed(4)])),
          ),
          journal_entry_id: entryId,
          committed_at: new Date(),
          updated_at: new Date(),
        });
      posted += 1;
    }

    return posted;
  }

  /*
   * The promotions of the order are reversed (cancel, void, refund, bill reopened):
   * a posted gift entry is reversed and the row goes back to pending; a gift line
   * not yet sent to the kitchen is removed (the next sync adds it again if it still applies).
   */
  async reverse(
    trx: Knex.Transaction,
    orderId: string,
    userId: string,
  ): Promise<number> {
    const order = await this.head(trx, orderId);

    if (!order) return 0;

    const rows = await this.rows(trx, orderId, ['pending', 'committed']);
    let count = 0;

    for (const row of rows) {
      if (row.status === 'committed') {
        let reversalId: string | null = null;

        if (row.journal_entry_id) {
          const cost = new Decimal(row.cost_amount ?? 0);
          const tax = new Decimal(row.tax_amount ?? 0);
          const description = `Reversal of free gift ${row.promotion_code} - order ${String(order.daily_no)}`;
          const lines: PostingLineInput[] = [
            {
              account_id: await this.mappings.resolveAccountId(
                'promotion_expense',
                order.branch_id,
                trx,
              ),
              branch_id: order.branch_id,
              credit: round4(cost.plus(tax)).toFixed(4),
              description,
            },
          ];

          for (const [cls, amount] of Object.entries(row.cost_by_class ?? {})) {
            const known = ACCOUNTING_CLASSES.find((c) => c === cls) ?? 'food';

            lines.push({
              account_id: await this.mappings.resolveAccountId(
                COGS_KEY_BY_CLASS[known],
                order.branch_id,
                trx,
              ),
              branch_id: order.branch_id,
              debit: new Decimal(amount).toFixed(4),
              description,
            });
          }

          if (tax.gt(0)) {
            lines.push({
              account_id: await this.mappings.resolveAccountId(
                'vat_payable',
                order.branch_id,
                trx,
              ),
              branch_id: order.branch_id,
              debit: tax.toFixed(4),
              description,
            });
          }

          const entry = await this.posting.postEntry(
            trx,
            {
              entry_date: order.business_date,
              entry_type: 'manual',
              description,
              source_module: 'PRM',
              source_event_id: `gift_rev:${row.id}:${String(row.post_seq)}`,
              amounts_in: 'branch_currency',
              lines,
            },
            userId,
          );

          reversalId = entry.id;
        }

        await trx('prm_gift_lines')
          .withSchema(APP)
          .where({ id: row.id })
          .update({
            status: 'pending',
            post_seq: row.post_seq + 1,
            journal_entry_id: null,
            reversal_entry_id: reversalId,
            committed_at: null,
            updated_at: new Date(),
          });
        row.status = 'pending';
        count += 1;
      }

      if (row.status === 'pending' && row.kitchen_status === 'pending') {
        await this.dropLine(trx, row, userId, 'promotion_reversed');
        count += 1;
      }
    }

    return count;
  }
}
