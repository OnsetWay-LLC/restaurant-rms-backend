import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  ListIntercompanyQueryDto,
  UpsertPricingPolicyDto,
} from './dto/trf-wave.dto';
import { TrfSettingsService } from './trf-settings.service';
import type { Transfer } from './transfers.types';
import type {
  EffectivePricing,
  IntercompanyBalanceRow,
  IntercompanyEntry,
  IntercompanyReport,
  PricingMethod,
  PricingPolicy,
} from './trf-wave.types';

const APP_SCHEMA = 'app';

interface EntryRow {
  id: string;
  transfer_id: string;
  transfer_number: string;
  voucher_id: string;
  voucher_number: string;
  due_from_branch_id: string;
  due_from_branch_name: string | null;
  due_to_branch_id: string;
  due_to_branch_name: string | null;
  pricing_method: PricingMethod;
  markup_percent: string;
  cost_value: string;
  transfer_value: string;
  returned_cost: string;
  written_off_cost: string;
  status: 'open' | 'settled';
  created_at: Date;
  settled_at: Date | null;
  settle_note: string | null;
}

/*
 * FR-TRF-017 / 018 / 019 — transfer pricing policy and the explicit
 * Due-To / Due-From between two branches.
 *
 * The journal entry between the books is still made by the inventory
 * posting at cost (current accounts 1108 / 2105, owned by ACC). This
 * service keeps the sub-ledger of what the destination branch owes the
 * source branch at the TRANSFER price, a snapshot taken at goods issue
 * (BR-TRF-12: a later policy change never recalculates it), and nets
 * returns and write-offs against it (FR-TRF-019).
 */
@Injectable()
export class TrfPricingService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: TrfSettingsService,
  ) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /*
   * ---------- policy ----------
   */

  listPolicies(): Promise<PricingPolicy[]> {
    return this.knex<PricingPolicy>('trf_pricing_policies')
      .withSchema(APP_SCHEMA)
      .orderBy([
        { column: 'source_branch_id', order: 'asc', nulls: 'first' },
        { column: 'destination_branch_id', order: 'asc', nulls: 'first' },
      ]);
  }

  async upsertPolicy(
    dto: UpsertPricingPolicyDto,
    actorUserId: string,
  ): Promise<PricingPolicy> {
    const source = dto.source_branch_id ?? null;
    const destination = dto.destination_branch_id ?? null;

    if ((source === null) !== (destination === null)) {
      throw new UnprocessableEntityException({
        code: 'PRICING_SCOPE_INVALID',
        message:
          'Send both source_branch_id and destination_branch_id, or neither.',
      });
    }

    if (source !== null && source === destination) {
      throw new UnprocessableEntityException({
        code: 'PRICING_SCOPE_INVALID',
        message: 'The two branches must be different.',
      });
    }

    const markup =
      dto.pricing_method === 'markup_percent' ? (dto.markup_percent ?? 0) : 0;

    if (dto.pricing_method === 'markup_percent' && markup <= 0) {
      throw new UnprocessableEntityException({
        code: 'MARKUP_REQUIRED',
        message: 'markup_percent must be greater than 0 for this method.',
      });
    }

    if (source !== null && destination !== null) {
      const found = await this.knex('branches')
        .withSchema(APP_SCHEMA)
        .whereIn('id', [source, destination])
        .count<{ count: string }[]>('id as count');

      if (Number(found[0]?.count ?? 0) !== 2) {
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Branch not found.',
        });
      }
    }

    const existing = await this.knex<PricingPolicy>('trf_pricing_policies')
      .withSchema(APP_SCHEMA)
      .modify((query) => {
        if (source === null) {
          void query.whereNull('source_branch_id');
        } else {
          void query.where({
            source_branch_id: source,
            destination_branch_id: destination,
          });
        }
      })
      .first<PricingPolicy | undefined>();

    const values = {
      pricing_method: dto.pricing_method,
      markup_percent: new Decimal(markup).toFixed(3),
      updated_at: new Date(),
      updated_by: actorUserId,
    };

    if (existing) {
      await this.knex('trf_pricing_policies')
        .withSchema(APP_SCHEMA)
        .where({ id: existing.id })
        .update(values);

      return this.getPolicy(existing.id);
    }

    const rows = await this.knex('trf_pricing_policies')
      .withSchema(APP_SCHEMA)
      .insert({
        source_branch_id: source,
        destination_branch_id: destination,
        ...values,
      })
      .returning<PricingPolicy[]>('*');

    return rows[0];
  }

  async deletePolicy(id: string): Promise<void> {
    const deleted = await this.knex('trf_pricing_policies')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .del();

    if (deleted === 0) {
      throw new NotFoundException({
        code: 'PRICING_POLICY_NOT_FOUND',
        message: 'Pricing policy not found.',
      });
    }
  }

  private async getPolicy(id: string): Promise<PricingPolicy> {
    const row = await this.knex<PricingPolicy>('trf_pricing_policies')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'PRICING_POLICY_NOT_FOUND',
        message: 'Pricing policy not found.',
      });
    }

    return row;
  }

  /*
   * A branch-pair exception wins over the restaurant-wide policy; no
   * policy = actual cost (FR-TRF-018 default).
   */
  async effective(
    db: Knex | Knex.Transaction,
    sourceBranchId: string,
    destinationBranchId: string,
  ): Promise<EffectivePricing> {
    const pair = await db<PricingPolicy>('trf_pricing_policies')
      .withSchema(APP_SCHEMA)
      .where({
        source_branch_id: sourceBranchId,
        destination_branch_id: destinationBranchId,
      })
      .first();

    if (pair) {
      return {
        pricing_method: pair.pricing_method,
        markup_percent: pair.markup_percent,
        scope: 'branch_pair',
      };
    }

    const tenant = await db<PricingPolicy>('trf_pricing_policies')
      .withSchema(APP_SCHEMA)
      .whereNull('source_branch_id')
      .first();

    if (tenant) {
      return {
        pricing_method: tenant.pricing_method,
        markup_percent: tenant.markup_percent,
        scope: 'tenant',
      };
    }

    return {
      pricing_method: 'actual_cost',
      markup_percent: '0.000',
      scope: 'default',
    };
  }

  /*
   * ---------- Due-To / Due-From ----------
   */

  /*
   * Called by the goods issue, in its transaction. No entry for a
   * transfer inside one branch (BR-TRF-11).
   */
  async recordIssue(
    trx: Knex.Transaction,
    transfer: Transfer,
    voucherId: string,
    actorUserId: string,
  ): Promise<void> {
    const head = await trx('branches')
      .withSchema(APP_SCHEMA)
      .where({ is_head_office: true })
      .first<{ id: string } | undefined>('id');

    const from = transfer.source_branch_id ?? head?.id ?? null;
    const to = transfer.destination_branch_id ?? head?.id ?? null;

    if (!from || !to || from === to) {
      return;
    }

    const sum: { rows: { cost: string }[] } = await trx.raw(
      `
      SELECT COALESCE(SUM(qty * COALESCE(unit_cost, 0)), 0)::text AS cost
      FROM ${APP_SCHEMA}.trf_voucher_lines
      WHERE voucher_id = ?
      `,
      [voucherId],
    );

    const cost = new Decimal(sum.rows[0]?.cost ?? 0);
    const pricing = await this.effective(trx, from, to);
    const value =
      pricing.pricing_method === 'markup_percent'
        ? cost.times(new Decimal(100).plus(pricing.markup_percent)).div(100)
        : cost;

    await trx('trf_intercompany_entries')
      .withSchema(APP_SCHEMA)
      .insert({
        transfer_id: transfer.id,
        voucher_id: voucherId,
        due_from_branch_id: from,
        due_to_branch_id: to,
        pricing_method: pricing.pricing_method,
        markup_percent: pricing.markup_percent,
        cost_value: cost.toFixed(4),
        transfer_value: value
          .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
          .toFixed(4),
        created_by: actorUserId,
      })
      .onConflict('voucher_id')
      .ignore();
  }

  async report(query: ListIntercompanyQueryDto): Promise<IntercompanyReport> {
    const settings = await this.settings.get();

    const found: unknown = await this.knex
      .from(`${APP_SCHEMA}.trf_intercompany_entries as e`)
      .join(`${APP_SCHEMA}.trf_transfers as t`, 't.id', 'e.transfer_id')
      .join(`${APP_SCHEMA}.trf_vouchers as v`, 'v.id', 'e.voucher_id')
      .leftJoin(`${APP_SCHEMA}.branches as bf`, 'bf.id', 'e.due_from_branch_id')
      .leftJoin(`${APP_SCHEMA}.branches as bt`, 'bt.id', 'e.due_to_branch_id')
      .select(
        'e.id',
        'e.transfer_id',
        't.transfer_number',
        'e.voucher_id',
        'v.voucher_number',
        'e.due_from_branch_id',
        'bf.name as due_from_branch_name',
        'e.due_to_branch_id',
        'bt.name as due_to_branch_name',
        'e.pricing_method',
        'e.markup_percent',
        'e.cost_value',
        'e.transfer_value',
        'e.status',
        'e.created_at',
        'e.settled_at',
        'e.settle_note',
        this.knex.raw(`(
          SELECT COALESCE(SUM(vl.qty * COALESCE(vl.unit_cost, 0)), 0)::text
          FROM ${APP_SCHEMA}.trf_vouchers rv
          JOIN ${APP_SCHEMA}.trf_voucher_lines vl ON vl.voucher_id = rv.id
          WHERE rv.transfer_id = e.transfer_id AND rv.voucher_type = 'RTV'
        ) AS returned_cost`),
        this.knex.raw(`(
          SELECT COALESCE(SUM(vl.qty * COALESCE(vl.unit_cost, 0)), 0)::text
          FROM ${APP_SCHEMA}.trf_vouchers wv
          JOIN ${APP_SCHEMA}.trf_voucher_lines vl ON vl.voucher_id = wv.id
          WHERE wv.transfer_id = e.transfer_id AND wv.voucher_type = 'WOF'
        ) AS written_off_cost`),
      )
      .modify((builder) => {
        if (query.status) {
          void builder.where('e.status', query.status);
        }

        if (query.branch_id) {
          void builder.where((inner) => {
            void inner
              .where('e.due_from_branch_id', query.branch_id as string)
              .orWhere('e.due_to_branch_id', query.branch_id as string);
          });
        }
      })
      .orderBy('e.created_at', 'desc');
    const rows = found as EntryRow[];

    const items: IntercompanyEntry[] = rows.map((row) => {
      const factor = new Decimal(100).plus(row.markup_percent).div(100);
      const returned = new Decimal(row.returned_cost).times(factor);
      const writtenOff = new Decimal(row.written_off_cost);

      /*
       * FR-TRF-019 — who pays for what was written off: the source
       * bears it → the destination is not charged for those goods.
       */
      const bornBySource =
        settings.variance_bearer === 'source'
          ? writtenOff.times(factor)
          : settings.variance_bearer === 'split'
            ? writtenOff.times(factor).div(2)
            : new Decimal(0);
      const net = Decimal.max(
        new Decimal(row.transfer_value).minus(returned).minus(bornBySource),
        0,
      );

      return {
        id: row.id,
        transfer_id: row.transfer_id,
        transfer_number: row.transfer_number,
        voucher_id: row.voucher_id,
        voucher_number: row.voucher_number,
        due_from_branch_id: row.due_from_branch_id,
        due_from_branch_name: row.due_from_branch_name,
        due_to_branch_id: row.due_to_branch_id,
        due_to_branch_name: row.due_to_branch_name,
        pricing_method: row.pricing_method,
        markup_percent: row.markup_percent,
        cost_value: new Decimal(row.cost_value).toFixed(4),
        transfer_value: new Decimal(row.transfer_value).toFixed(4),
        returned_value: returned.toFixed(4),
        written_off_cost: writtenOff.toFixed(4),
        written_off_borne_by_source: bornBySource.toFixed(4),
        net_due: net.toFixed(4),
        status: row.status,
        created_at: row.created_at,
        settled_at: row.settled_at,
        settle_note: row.settle_note,
      };
    });

    const balances = new Map<string, IntercompanyBalanceRow>();

    for (const item of items) {
      if (item.status !== 'open') {
        continue;
      }

      const key = `${item.due_from_branch_id}|${item.due_to_branch_id}`;
      const current = balances.get(key) ?? {
        due_from_branch_id: item.due_from_branch_id,
        due_from_branch_name: item.due_from_branch_name,
        due_to_branch_id: item.due_to_branch_id,
        due_to_branch_name: item.due_to_branch_name,
        open_entries: 0,
        net_due: '0.0000',
      };

      current.open_entries += 1;
      current.net_due = new Decimal(current.net_due)
        .plus(item.net_due)
        .toFixed(4);
      balances.set(key, current);
    }

    return { items, balances: [...balances.values()] };
  }

  async settle(
    id: string,
    note: string | undefined,
    actorUserId: string,
  ): Promise<void> {
    const updated = await this.knex('trf_intercompany_entries')
      .withSchema(APP_SCHEMA)
      .where({ id, status: 'open' })
      .update({
        status: 'settled',
        settled_at: new Date(),
        settled_by: actorUserId,
        settle_note: note?.trim() || null,
      });

    if (updated === 0) {
      throw new NotFoundException({
        code: 'INTERCOMPANY_ENTRY_NOT_FOUND',
        message: 'Open Due-To / Due-From entry not found.',
      });
    }
  }
}
