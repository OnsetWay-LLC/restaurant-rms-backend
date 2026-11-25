import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { CrmAuditService } from '../common/crm-audit.service';
import type { MergeCustomersDto } from '../dto/crm-extra.dto';
import { CustomersService } from '../customers/customers.service';

const APP = 'app';

interface MergeCustomer {
  id: string;
  anonymized_at: Date | null;
  merged_into: string | null;
  lifetime_orders: number;
  lifetime_spend: string;
  first_order_at: Date | null;
  last_order_at: Date | null;
}

/*
 * Decision C4 — merging duplicate customers. The duplicate is never
 * deleted: it is marked merged_into the survivor and everything that
 * pointed at it (orders, invoices, payments, cheques, refunds, visits,
 * preferences, addresses, notes, occasions, credit limit, tax exemptions,
 * data requests and the wallet) moves to the survivor, with a full trail.
 */
@Injectable()
export class MergeService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: CrmAuditService,
    private readonly customers: CustomersService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async merge(
    survivorId: string,
    dto: MergeCustomersDto,
    user: AuthenticatedUserContext,
  ) {
    const dupId = dto.duplicate_id;

    if (survivorId === dupId) {
      throw new UnprocessableEntityException({
        code: 'CRM_MERGE_SAME_CUSTOMER',
        message: 'A customer cannot be merged into itself.',
      });
    }

    await this.db().transaction(async (trx) => {
      /* lock both files in a fixed order to avoid deadlocks */
      const ids = [survivorId, dupId].sort();
      const rows = await trx('crm_customers')
        .withSchema(APP)
        .whereIn('id', ids)
        .orderBy('id')
        .forUpdate()
        .select<MergeCustomer[]>(
          'id',
          'anonymized_at',
          'merged_into',
          'lifetime_orders',
          'lifetime_spend',
          'first_order_at',
          'last_order_at',
        );
      const survivor = rows.find((r) => r.id === survivorId);
      const dup = rows.find((r) => r.id === dupId);

      if (!survivor || !dup) {
        throw new NotFoundException({
          code: 'CRM_CUSTOMER_NOT_FOUND',
          message: 'Customer was not found.',
        });
      }

      for (const c of [survivor, dup]) {
        if (c.anonymized_at || c.merged_into) {
          throw new ConflictException({
            code: 'CRM_MERGE_NOT_ALLOWED',
            message:
              'An anonymized or already merged file cannot take part in a merge.',
            customer_id: c.id,
          });
        }
      }

      /* simple re-links */
      for (const table of [
        'pos_orders',
        'pos_invoices',
        'pos_payments',
        'pos_cheques',
        'pos_refunds',
        'crm_customer_visits',
        'crm_customer_notes',
        'crm_customer_occasions',
        'crm_dsar_requests',
        'tax_invoice_exemptions',
      ]) {
        await trx(table)
          .withSchema(APP)
          .where({ customer_id: dupId })
          .update({ customer_id: survivorId });
      }

      /* addresses: the survivor keeps its default */
      await trx('crm_customer_addresses')
        .withSchema(APP)
        .where({ customer_id: dupId })
        .update({ customer_id: survivorId, is_default: false });

      /* preferences: skip what the survivor already has */
      await trx.raw(
        `UPDATE ${APP}.crm_customer_preferences p
            SET customer_id = ?
          WHERE p.customer_id = ?
            AND NOT EXISTS (
              SELECT 1 FROM ${APP}.crm_customer_preferences s
               WHERE s.customer_id = ? AND s.preference_type = p.preference_type
                 AND lower(s.value) = lower(p.value))`,
        [survivorId, dupId, survivorId],
      );
      await trx('crm_customer_preferences')
        .withSchema(APP)
        .where({ customer_id: dupId })
        .delete();

      /* credit limit: the survivor's wins, otherwise the duplicate's moves */
      const survivorLimit = await trx('pos_credit_limits')
        .withSchema(APP)
        .where({ customer_id: survivorId })
        .select<{ customer_id: string }[]>('customer_id')
        .first();

      if (survivorLimit) {
        await trx('pos_credit_limits')
          .withSchema(APP)
          .where({ customer_id: dupId })
          .delete();
      } else {
        await trx('pos_credit_limits')
          .withSchema(APP)
          .where({ customer_id: dupId })
          .update({ customer_id: survivorId });
      }

      /* VIP: keep the higher tier */
      const tiers = await trx('crm_customer_vip_status as vs')
        .withSchema(APP)
        .join('crm_vip_tiers as t', 't.id', 'vs.tier_id')
        .whereIn('vs.customer_id', [survivorId, dupId])
        .select<{ customer_id: string; tier_id: string; priority: number }[]>(
          'vs.customer_id',
          'vs.tier_id',
          't.priority',
        );
      const sTier = tiers.find((t) => t.customer_id === survivorId);
      const dTier = tiers.find((t) => t.customer_id === dupId);

      if (dTier && (!sTier || dTier.priority > sTier.priority)) {
        await trx('crm_customer_vip_status')
          .withSchema(APP)
          .insert({
            customer_id: survivorId,
            tier_id: dTier.tier_id,
            effective_from: trx.fn.now(),
          })
          .onConflict('customer_id')
          .merge({
            tier_id: dTier.tier_id,
            effective_from: trx.fn.now(),
            at_risk_since: null,
          });
        await trx('crm_vip_tier_history')
          .withSchema(APP)
          .insert({
            customer_id: survivorId,
            from_tier_id: sTier?.tier_id ?? null,
            to_tier_id: dTier.tier_id,
            trigger_type: 'manual',
            reason: `Merged customer file: ${dto.reason}`,
            changed_by: user.claims.sub,
          });
      }

      await trx('crm_customer_vip_status')
        .withSchema(APP)
        .where({ customer_id: dupId })
        .delete();

      await this.moveWallet(
        trx,
        survivorId,
        dupId,
        user.claims.sub,
        dto.reason,
      );

      /* statistics */
      await trx.raw(
        `UPDATE ${APP}.crm_customers
            SET lifetime_orders = lifetime_orders + ?,
                lifetime_spend = lifetime_spend + ?,
                first_order_at = LEAST(first_order_at, ?::timestamptz),
                last_order_at = GREATEST(last_order_at, ?::timestamptz),
                updated_at = now(), updated_by = ?
          WHERE id = ?`,
        [
          dup.lifetime_orders,
          dup.lifetime_spend,
          dup.first_order_at,
          dup.last_order_at,
          user.claims.sub,
          survivorId,
        ],
      );

      await trx('crm_customers').withSchema(APP).where({ id: dupId }).update({
        merged_into: survivorId,
        merged_at: trx.fn.now(),
        lifetime_orders: 0,
        lifetime_spend: 0,
        updated_at: trx.fn.now(),
        updated_by: user.claims.sub,
      });

      for (const customerId of [survivorId, dupId]) {
        await this.audit.record(
          {
            customerId,
            entityType: 'crm_customer',
            entityId: customerId,
            eventType:
              customerId === survivorId
                ? 'customer_merge_survivor'
                : 'customer_merged_away',
            after: {
              survivor_id: survivorId,
              duplicate_id: dupId,
              reason: dto.reason,
            },
            actorUserId: user.claims.sub,
          },
          trx,
        );
      }
    });

    return this.customers.get(survivorId);
  }

  /* the stored value moves between customers; the liability does not change */
  private async moveWallet(
    trx: Knex.Transaction,
    survivorId: string,
    dupId: string,
    userId: string,
    reason: string,
  ): Promise<void> {
    const dupWallet = await trx('crm_wallets')
      .withSchema(APP)
      .where({ customer_id: dupId })
      .forUpdate()
      .select<{ balance: string }[]>('balance')
      .first();
    const amount = new Decimal(dupWallet?.balance ?? 0);

    if (amount.lte(0)) return;

    await trx.raw(
      `INSERT INTO ${APP}.crm_wallets (customer_id) VALUES (?) ON CONFLICT DO NOTHING`,
      [survivorId],
    );
    const survivorWallet = await trx('crm_wallets')
      .withSchema(APP)
      .where({ customer_id: survivorId })
      .forUpdate()
      .select<{ balance: string }[]>('balance')
      .first();
    const survivorBalance = new Decimal(survivorWallet?.balance ?? 0).plus(
      amount,
    );
    const funding = await trx('crm_wallet_funding')
      .withSchema(APP)
      .where({ customer_id: dupId })
      .andWhere('balance', '>', 0)
      .select<{ branch_id: string; balance: string }[]>('branch_id', 'balance');
    const parts = funding.map((f) => ({
      branch_id: f.branch_id,
      amount: f.balance,
    }));

    for (const f of funding) {
      await trx.raw(
        `INSERT INTO ${APP}.crm_wallet_funding (customer_id, branch_id, balance)
         VALUES (?, ?, ?)
         ON CONFLICT (customer_id, branch_id)
         DO UPDATE SET balance = ${APP}.crm_wallet_funding.balance + EXCLUDED.balance`,
        [survivorId, f.branch_id, f.balance],
      );
    }

    await trx('crm_wallet_funding')
      .withSchema(APP)
      .where({ customer_id: dupId })
      .update({ balance: 0 });
    await trx('crm_wallets')
      .withSchema(APP)
      .where({ customer_id: dupId })
      .update({ balance: 0, updated_at: trx.fn.now() });
    await trx('crm_wallets')
      .withSchema(APP)
      .where({ customer_id: survivorId })
      .update({
        balance: survivorBalance.toFixed(4),
        updated_at: trx.fn.now(),
      });

    const branchId = funding[0]?.branch_id;

    if (!branchId) return;

    await trx('crm_wallet_transactions')
      .withSchema(APP)
      .insert([
        {
          customer_id: dupId,
          tx_type: 'adjust_out',
          amount: amount.negated().toFixed(4),
          balance_after: '0.0000',
          branch_id: branchId,
          funding: JSON.stringify(parts),
          reference_type: 'customer_merge',
          reference_id: survivorId,
          idempotency_key: `merge:${dupId}:out`,
          reason: `Merged into ${survivorId}: ${reason}`,
          created_by: userId,
        },
        {
          customer_id: survivorId,
          tx_type: 'adjust_in',
          amount: amount.toFixed(4),
          balance_after: survivorBalance.toFixed(4),
          branch_id: branchId,
          funding: JSON.stringify(parts),
          reference_type: 'customer_merge',
          reference_id: dupId,
          idempotency_key: `merge:${dupId}:in`,
          reason: `Merged from ${dupId}: ${reason}`,
          created_by: userId,
        },
      ]);
  }
}
