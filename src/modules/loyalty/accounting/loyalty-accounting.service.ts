import { HttpException, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { MAPPING_KEY_LABELS } from '../../accounting/accounting.constants';
import type { MappingKey } from '../../accounting/accounting.constants';
import { BooksService } from '../../accounting/books/books.service';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import { dbToday } from '../common/loyalty-util';
import { LOYALTY_APP as APP } from '../loyalty.types';
import type { AccountingMethod, AmountPart } from '../loyalty.types';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';

/*
 * What the program needs in each branch's books. The deferred method
 * (IFRIC 13 style) keeps the value of earned points as a liability:
 *
 *   earn            Dr 4301004 points redemption discount   Cr 2104005 liability
 *   cancel (refund) Dr 2104005                               Cr 4301004
 *   bonus / adjust+ Dr 5204001 rewards cost                  Cr 2104005
 *   adjust-         Dr 2104005                               Cr 5204001
 *   expiry          Dr 2104005                               Cr 4401005 expired income
 *   reward given    Dr 2104005                               Cr 4301004 (revenue is recognised)
 *   revaluation     between 2104005 and 4301004
 *
 * A redemption as a payment is posted by the POS sale entry itself: the
 * tender line debits 2104005 (deferred) or 5204001 (simple) in the book of
 * each lot's branch — the parts come from redeemPoints().
 * The simple method keeps no liability: only the redemption cost is booked.
 */
export type EntryKind =
  | 'earn'
  | 'earn_reversal'
  | 'grant'
  | 'grant_reversal'
  | 'expire'
  | 'release'
  | 'release_reversal'
  | 'revalue_up'
  | 'revalue_down';

const PAIRS: Record<EntryKind, [MappingKey, MappingKey]> = {
  earn: ['loyalty_redemption_discount', 'loyalty_liability'],
  earn_reversal: ['loyalty_liability', 'loyalty_redemption_discount'],
  grant: ['loyalty_rewards_cost', 'loyalty_liability'],
  grant_reversal: ['loyalty_liability', 'loyalty_rewards_cost'],
  expire: ['loyalty_liability', 'loyalty_expired_income'],
  release: ['loyalty_liability', 'loyalty_redemption_discount'],
  release_reversal: ['loyalty_redemption_discount', 'loyalty_liability'],
  revalue_up: ['loyalty_redemption_discount', 'loyalty_liability'],
  revalue_down: ['loyalty_liability', 'loyalty_redemption_discount'],
};

export const DEFERRED_KEYS: MappingKey[] = [
  'loyalty_liability',
  'loyalty_redemption_discount',
  'loyalty_expired_income',
  'loyalty_rewards_cost',
];

export const SIMPLE_KEYS: MappingKey[] = [
  'loyalty_rewards_cost',
  'loyalty_redemption_discount',
];

export function settlementKey(method: AccountingMethod): MappingKey {
  return method === 'deferred' ? 'loyalty_liability' : 'loyalty_rewards_cost';
}

@Injectable()
export class LoyaltyAccountingService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly posting: PostingService,
    private readonly mappings: MappingsService,
    private readonly books: BooksService,
    private readonly settings: LoyaltySettingsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  requiredKeys(method: AccountingMethod): MappingKey[] {
    return method === 'deferred' ? DEFERRED_KEYS : SIMPLE_KEYS;
  }

  /*
   * The system accounts a branch still lacks (an empty list = ready).
   * A branch whose book is not opened yet reports every key.
   */
  async missingMappings(
    trx: Knex.Transaction,
    branchId: string,
    method: AccountingMethod,
  ): Promise<{ key: string; label: string }[]> {
    const keys = this.requiredKeys(method);

    try {
      await this.books.ensureBook(trx, branchId);
    } catch (error) {
      if (!(error instanceof HttpException)) throw error;

      return keys.map((key) => ({ key, label: MAPPING_KEY_LABELS[key] }));
    }

    const rows = await trx('acc_account_mappings')
      .withSchema(APP)
      .where({ book_branch_id: branchId })
      .whereIn('mapping_key', keys)
      .select<{ mapping_key: string }[]>('mapping_key');
    const mapped = new Set(rows.map((row) => row.mapping_key));

    return keys
      .filter((key) => !mapped.has(key))
      .map((key) => ({ key, label: MAPPING_KEY_LABELS[key] }));
  }

  /*
   * One balanced entry; each part is booked inside the book of its own
   * branch (so no inter-branch settlement is needed). Returns the entry id,
   * or null when the method keeps no liability / the amount is zero.
   */
  async post(
    trx: Knex.Transaction,
    input: {
      kind: EntryKind;
      sourceEventId: string;
      parts: AmountPart[];
      description: string;
      userId: string | null;
      method: AccountingMethod;
    },
  ): Promise<string | null> {
    if (input.method !== 'deferred') return null;

    const parts = input.parts.filter((part) => new Decimal(part.amount).gt(0));

    if (parts.length === 0) return null;

    const [debitKey, creditKey] = PAIRS[input.kind];
    const lines: {
      account_id: string;
      branch_id: string;
      debit?: string;
      credit?: string;
      description: string;
    }[] = [];

    for (const part of parts) {
      const amount = new Decimal(part.amount).toFixed(4);

      lines.push({
        account_id: await this.mappings.resolveAccountId(
          debitKey,
          part.branch_id,
          trx,
        ),
        branch_id: part.branch_id,
        debit: amount,
        description: input.description,
      });
      lines.push({
        account_id: await this.mappings.resolveAccountId(
          creditKey,
          part.branch_id,
          trx,
        ),
        branch_id: part.branch_id,
        credit: amount,
        description: input.description,
      });
    }

    const entry = await this.posting.postEntry(
      trx,
      {
        entry_date: await dbToday(trx),
        entry_type: 'manual',
        description: input.description,
        source_module: 'loy',
        source_event_id: input.sourceEventId,
        amounts_in: 'branch_currency',
        lines,
      },
      input.userId,
    );

    return entry.id;
  }

  /*
   * A changed point value (100 points = 1.000 → 50 points = 1.000) changes
   * what the liability is worth: one entry per branch for the difference,
   * and the open lots take the new unit value. Runs once per rule row, when
   * its effective date has come.
   */
  async revalueIfDue(userId: string | null): Promise<number> {
    let processed = 0;

    for (;;) {
      const done = await this.db().transaction(async (trx) => {
        const row = await trx('loy_settings_history')
          .withSchema(APP)
          .whereNull('revalued_at')
          .andWhere('effective_from', '<=', trx.fn.now())
          .orderBy('effective_from', 'asc')
          .forUpdate()
          .select<
            { id: string; effective_from: Date; points_per_unit: number }[]
          >('id', 'effective_from', 'points_per_unit')
          .first();

        if (!row) return false;

        const previous = await trx('loy_settings_history')
          .withSchema(APP)
          .where('effective_from', '<', row.effective_from)
          .orderBy('effective_from', 'desc')
          .select<{ points_per_unit: number }[]>('points_per_unit')
          .first();
        const core = await this.settings.current(trx);
        const newUnit = new Decimal(1).div(row.points_per_unit);

        if (previous && previous.points_per_unit !== row.points_per_unit) {
          const sums = await trx('loy_point_lots')
            .withSchema(APP)
            .where('points_remaining', '>', 0)
            .whereNull('expired_at')
            .groupBy('branch_id')
            .select<{ branch_id: string; points: string; value: string }[]>(
              'branch_id',
              trx.raw('SUM(points_remaining)::text AS points'),
              trx.raw('SUM(points_remaining * unit_value)::text AS value'),
            );

          for (const sum of sums) {
            const delta = newUnit
              .mul(sum.points)
              .minus(sum.value)
              .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

            if (delta.isZero()) continue;

            await this.post(trx, {
              kind: delta.gt(0) ? 'revalue_up' : 'revalue_down',
              sourceEventId: `loy-reval:${row.id}:${sum.branch_id}`,
              parts: [
                { branch_id: sum.branch_id, amount: delta.abs().toFixed(4) },
              ],
              description: `Loyalty point value revaluation (${previous.points_per_unit} → ${row.points_per_unit} points per unit)`,
              userId,
              method: core.accounting_method,
            });
          }

          await trx('loy_point_lots')
            .withSchema(APP)
            .where('points_remaining', '>', 0)
            .whereNull('expired_at')
            .update({ unit_value: newUnit.toFixed(8) });
        }

        await trx('loy_settings_history')
          .withSchema(APP)
          .where({ id: row.id })
          .update({ revalued_at: trx.fn.now() });

        return true;
      });

      if (!done) break;

      processed += 1;
    }

    return processed;
  }
}
