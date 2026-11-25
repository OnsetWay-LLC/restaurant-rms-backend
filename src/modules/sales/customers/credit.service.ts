import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { SalAlertsService } from '../common/sal-alerts.service';
import { SalAuditService } from '../common/sal-audit.service';
import { conflict, forbidden, notFound } from '../common/sal-errors';
import { dec, s4, todayYmd } from '../common/sal-money';
import { SalSettingsService } from '../common/sal-settings.service';
import { APP } from '../sales.constants';

import type { CreditOverrideDto, SetCreditLimitDto } from './customers.dto';

export interface SalCustomerRow {
  id: string;
  customer_no: string;
  customer_type: string;
  legal_name_ar: string;
  legal_name_en: string | null;
  tax_registration_no: string | null;
  billing_address: Record<string, unknown> | null;
  shipping_address: Record<string, unknown> | null;
  payment_terms_days: number;
  default_currency_code: string;
  credit_limit: string;
  credit_warning_threshold_pct: string;
  sales_rep_user_id: string | null;
  collector_user_id: string | null;
  status: string;
  blacklist_reason: string | null;
  linked_crm_customer_id: string | null;
  house_account_enabled: boolean;
  tax_exemption_id: string | null;
  created_at: Date;
  updated_at: Date | null;
  created_by: string | null;
  updated_by: string | null;
}

export interface CreditPosition {
  customer_id: string;
  currency_code: string;
  credit_limit: string;
  /* SAL receivable: open invoices - unallocated receipts - unapplied credit notes */
  outstanding: string;
  /* invoices waiting for approval / posting */
  committed_unposted: string;
  /* open «on account» sales of the linked CRM customer (POS) */
  pos_on_account: string;
  exposure: string;
  available: string;
  usage_pct: string;
  warning_threshold_pct: string;
  warning: boolean;
  over_limit: boolean;
}

export interface PositionSql {
  invoices_open: string;
  receipts_unallocated: string;
  cn_unapplied: string;
  pv_unlinked: string;
  committed: string;
  pos_on_account: string;
}

export interface CreditCheckInput {
  customerId: string;
  /* what the new document adds to the exposure */
  additional: Decimal;
  /* an approved invoice being posted is already in "committed" */
  alreadyCommitted?: Decimal;
  branchId: string | null;
  documentType: string;
  documentId: string | null;
  /* a user (or POS approver) with the override permission, already verified by the caller */
  override?: { userId: string; reason: string };
  /* the caller asked for an override but lacks the permission -> 403 instead of 409 */
  overrideDenied?: boolean;
}

export interface CreditCheckResult {
  hold_id: string | null;
  warning: boolean;
  position: CreditPosition;
}

export interface HoldRow {
  id: string;
  customer_id: string;
  reason: string;
  amount_at_override: string;
  max_amount: string | null;
  overridden_by: string;
  overridden_at: Date;
  expires_at: Date | null;
  consumed_at: Date | null;
  consumed_document_type: string | null;
  consumed_document_id: string | null;
}

/*
 * FR-SAL-002 / BR-SAL-02 — the credit limit and its monitoring. One number
 * per customer for all branches (open question 1: unified limit).
 *
 * Exposure = SAL receivable + invoices waiting to be posted + the POS
 * «on account» balance of the linked CRM customer (house account). Only
 * documents in the customer's own currency count against the limit
 * (BR-SAL-11).
 */
@Injectable()
export class SalCreditService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: SalSettingsService,
    private readonly audit: SalAuditService,
    private readonly alerts: SalAlertsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async requireCustomer(
    db: Knex | Knex.Transaction,
    id: string,
    forUpdate = false,
  ): Promise<SalCustomerRow> {
    const query = db('sal_customers').withSchema(APP).where({ id });

    if (forUpdate) query.forUpdate();

    const row = await query.select<SalCustomerRow[]>('*').first();

    if (!row) {
      throw notFound('SAL_CUSTOMER_NOT_FOUND', 'Customer was not found.');
    }

    return row;
  }

  /* ------------------------------ position ------------------------ */

  async position(
    db: Knex | Knex.Transaction,
    customer: SalCustomerRow,
  ): Promise<CreditPosition> {
    const cid = '(SELECT cid FROM p)';
    const cur = '(SELECT cur FROM p)';
    const result = await db.raw<{ rows: PositionSql[] }>(
      `
      WITH p AS (SELECT CAST(? AS uuid) AS cid, CAST(? AS varchar) AS cur)
      SELECT
        CAST(COALESCE((SELECT SUM(i.total_amount - i.paid_amount - i.credited_amount - i.written_off_amount)
                    FROM ${APP}.sal_invoices i
                   WHERE i.customer_id = ${cid} AND i.status = 'posted' AND i.currency_code = ${cur}), 0) AS text)
          AS invoices_open,
        CAST(COALESCE((SELECT SUM(r.amount - COALESCE(a.alloc, 0))
                    FROM ${APP}.sal_receipt_vouchers r
                    JOIN ${APP}.sal_voucher_types t ON t.id = r.voucher_type_id
                    LEFT JOIN LATERAL (
                      SELECT SUM(allocated_amount) AS alloc FROM ${APP}.sal_payment_allocations
                       WHERE receipt_voucher_id = r.id AND voided_at IS NULL) a ON true
                   WHERE r.customer_id = ${cid} AND r.status = 'posted' AND r.is_reversal = false
                     AND r.currency_code = ${cur} AND t.counter_mapping_key = 'accounts_receivable'), 0) AS text)
          AS receipts_unallocated,
        CAST(COALESCE((SELECT SUM(c.total_amount - c.applied_amount - c.refunded_amount)
                    FROM ${APP}.sal_credit_notes c
                   WHERE c.customer_id = ${cid} AND c.status = 'posted' AND c.currency_code = ${cur}), 0) AS text)
          AS cn_unapplied,
        CAST(COALESCE((SELECT SUM(pv.amount)
                    FROM ${APP}.sal_payment_vouchers pv
                    JOIN ${APP}.sal_voucher_types t ON t.id = pv.voucher_type_id
                   WHERE pv.customer_id = ${cid} AND pv.status = 'posted' AND pv.is_reversal = false
                     AND pv.credit_note_id IS NULL AND pv.currency_code = ${cur}
                     AND t.counter_mapping_key = 'accounts_receivable'), 0) AS text)
          AS pv_unlinked,
        CAST(COALESCE((SELECT SUM(i.total_amount)
                    FROM ${APP}.sal_invoices i
                   WHERE i.customer_id = ${cid} AND i.status IN ('pending_approval','approved')
                     AND i.currency_code = ${cur}), 0) AS text)
          AS committed,
        CAST(COALESCE((
          SELECT (
            COALESCE((SELECT SUM(pp.amount) FROM ${APP}.pos_payments pp
                       WHERE pp.customer_id = c.linked_crm_customer_id
                         AND pp.method = 'on_account' AND pp.status = 'completed'), 0)
            - COALESCE((SELECT SUM(v.amount) FROM ${APP}.acc_cash_vouchers v
                         JOIN ${APP}.acc_journal_entries je ON je.id = v.journal_entry_id
                        WHERE v.party_type = 'customer' AND v.party_id = c.linked_crm_customer_id
                          AND v.kind = 'receipt' AND je.status <> 'reversed'), 0)
            - COALESCE((SELECT SUM(rf.amount) FROM ${APP}.pos_refunds rf
                         WHERE rf.customer_id = c.linked_crm_customer_id
                           AND rf.method = 'on_account' AND rf.status = 'completed'), 0))
            FROM ${APP}.sal_customers c
           WHERE c.id = ${cid} AND c.house_account_enabled = true
             AND c.linked_crm_customer_id IS NOT NULL), 0) AS text)
          AS pos_on_account
      `,
      [customer.id, customer.default_currency_code],
    );
    const row = result.rows[0];
    const outstanding = dec(row.invoices_open)
      .minus(row.receipts_unallocated)
      .minus(row.cn_unapplied)
      .plus(row.pv_unlinked);
    const committed = dec(row.committed);
    const pos = dec(row.pos_on_account);
    const exposure = outstanding.plus(committed).plus(pos);
    const limit = dec(customer.credit_limit);
    const threshold = dec(customer.credit_warning_threshold_pct);
    const usage = limit.gt(0)
      ? exposure.dividedBy(limit).times(100)
      : exposure.gt(0)
        ? new Decimal(100)
        : new Decimal(0);

    return {
      customer_id: customer.id,
      currency_code: customer.default_currency_code,
      credit_limit: s4(limit),
      outstanding: s4(outstanding),
      committed_unposted: s4(committed),
      pos_on_account: s4(pos),
      exposure: s4(exposure),
      available: s4(Decimal.max(limit.minus(exposure), 0)),
      usage_pct: usage.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
      warning_threshold_pct: threshold.toFixed(2),
      warning: usage.gte(threshold) && exposure.gt(0),
      over_limit: exposure.gt(limit),
    };
  }

  async status(customerId: string): Promise<CreditPosition> {
    const customer = await this.requireCustomer(this.db(), customerId);

    return this.position(this.db(), customer);
  }

  /* ----------------------------- the check ------------------------ */

  /*
   * Locks the customer row (two documents cannot spend the last available
   * amount together), refuses blacklisted / inactive / on-hold customers,
   * and either passes, consumes a documented override, or throws
   * 409 CREDIT_LIMIT_EXCEEDED.
   */
  async assertCanSell(
    trx: Knex.Transaction,
    input: CreditCheckInput,
  ): Promise<CreditCheckResult> {
    const customer = await this.requireCustomer(trx, input.customerId, true);

    this.assertStatusAllowsSale(customer);

    const position = await this.position(trx, customer);
    const exposure = dec(position.exposure).minus(input.alreadyCommitted ?? 0);
    const projected = exposure.plus(input.additional);
    const limit = dec(customer.credit_limit);

    if (projected.lte(limit)) {
      const warning =
        limit.gt(0) &&
        projected
          .dividedBy(limit)
          .times(100)
          .gte(customer.credit_warning_threshold_pct);

      if (warning) {
        await this.alerts.raise(
          {
            alertType: 'credit_warning',
            customerId: customer.id,
            branchId: input.branchId,
            refType: 'sal_customer',
            refId: customer.id,
            message: `${customer.legal_name_ar} reached ${projected
              .dividedBy(limit)
              .times(100)
              .toFixed(0)}% of the credit limit.`,
            assignedUserId: customer.collector_user_id,
            dedupeKey: `credit_warning:${customer.id}:${todayYmd()}`,
          },
          trx,
        );
      }

      return { hold_id: null, warning, position };
    }

    const holdId = await this.consumeOverride(trx, customer, input, exposure);

    if (holdId) return { hold_id: holdId, warning: true, position };

    if (input.overrideDenied) {
      throw forbidden(
        'PERMISSION_DENIED',
        'Overriding the credit limit needs sal.credit_hold.override.',
      );
    }

    throw conflict(
      'CREDIT_LIMIT_EXCEEDED',
      'The credit limit of this customer would be exceeded.',
      {
        credit_limit: s4(limit),
        outstanding: position.outstanding,
        exposure: s4(exposure),
        requested: s4(input.additional),
        available: s4(Decimal.max(limit.minus(exposure), 0)),
      },
    );
  }

  assertStatusAllowsSale(customer: SalCustomerRow): void {
    if (customer.status === 'blacklisted') {
      throw conflict(
        'SAL_CUSTOMER_BLACKLISTED',
        'This customer is blacklisted; no new sale is allowed.',
        { reason: customer.blacklist_reason },
      );
    }

    if (customer.status === 'inactive') {
      throw conflict('SAL_CUSTOMER_INACTIVE', 'This customer is inactive.');
    }

    if (customer.status === 'on_hold') {
      throw conflict(
        'SAL_CUSTOMER_ON_HOLD',
        'This customer is on hold; only receipts are accepted.',
      );
    }
  }

  private async consumeOverride(
    trx: Knex.Transaction,
    customer: SalCustomerRow,
    input: CreditCheckInput,
    exposure: Decimal,
  ): Promise<string | null> {
    /* a manager already authorised the next document (credit-holds/override) */
    const pending = await trx('sal_credit_holds')
      .withSchema(APP)
      .where({ customer_id: customer.id })
      .whereNull('consumed_at')
      .andWhere((builder) => {
        void builder
          .whereNull('expires_at')
          .orWhere('expires_at', '>', trx.fn.now());
      })
      .orderBy('overridden_at', 'asc')
      .forUpdate()
      .select<HoldRow[]>('*');

    for (const hold of pending) {
      if (hold.max_amount !== null && input.additional.gt(hold.max_amount)) {
        continue;
      }

      await trx('sal_credit_holds')
        .withSchema(APP)
        .where({ id: hold.id })
        .update({
          consumed_at: trx.fn.now(),
          consumed_document_type: input.documentType,
          consumed_document_id: input.documentId,
        });

      return hold.id;
    }

    if (!input.override) return null;

    const reason = input.override.reason.trim();

    if (reason.length < 10) {
      throw conflict(
        'CREDIT_LIMIT_EXCEEDED',
        'A documented reason of at least 10 characters is needed to override the credit limit.',
      );
    }

    const [hold] = await trx('sal_credit_holds')
      .withSchema(APP)
      .insert({
        customer_id: customer.id,
        branch_id: input.branchId,
        reason,
        amount_at_override: s4(exposure),
        max_amount: s4(input.additional),
        overridden_by: input.override.userId,
        consumed_at: trx.fn.now(),
        consumed_document_type: input.documentType,
        consumed_document_id: input.documentId,
      })
      .returning<HoldRow[]>('*');

    await this.audit.record(
      {
        customerId: customer.id,
        entityType: 'sal_credit_hold',
        entityId: hold.id,
        eventType: 'credit_hold_overridden',
        after: {
          reason,
          amount: s4(input.additional),
          document: input.documentType,
        },
        actorUserId: input.override.userId,
      },
      trx,
    );

    return hold.id;
  }

  /* --------------------------- endpoints -------------------------- */

  async setLimit(
    customerId: string,
    dto: SetCreditLimitDto,
    user: AuthenticatedUserContext,
  ): Promise<{
    customer: SalCustomerRow;
    position: CreditPosition;
    warning: string | null;
  }> {
    return this.db().transaction(async (trx) => {
      const before = await this.requireCustomer(trx, customerId, true);
      const [updated] = await trx('sal_customers')
        .withSchema(APP)
        .where({ id: customerId })
        .update({
          credit_limit: s4(dto.credit_limit),
          credit_warning_threshold_pct:
            dto.credit_warning_threshold_pct ??
            before.credit_warning_threshold_pct,
          updated_at: trx.fn.now(),
          updated_by: user.claims.sub,
        })
        .returning<SalCustomerRow[]>('*');
      const position = await this.position(trx, updated);

      await this.audit.record(
        {
          customerId,
          entityType: 'sal_customer',
          entityId: customerId,
          eventType: 'credit_limit_changed',
          before: {
            credit_limit: before.credit_limit,
            threshold: before.credit_warning_threshold_pct,
          },
          after: {
            credit_limit: updated.credit_limit,
            threshold: updated.credit_warning_threshold_pct,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      /* lowering below what is owed is allowed; it blocks new sales only */
      return {
        customer: updated,
        position,
        warning: position.over_limit
          ? 'The current balance is above the new limit; new credit sales are blocked until it comes down.'
          : null,
      };
    });
  }

  async createOverride(
    customerId: string,
    dto: CreditOverrideDto,
    idempotencyKey: string,
    user: AuthenticatedUserContext,
  ): Promise<HoldRow> {
    return this.db().transaction(async (trx) => {
      const customer = await this.requireCustomer(trx, customerId, true);
      const again = await trx('sal_credit_holds')
        .withSchema(APP)
        .where({ idempotency_key: `${user.claims.sub}:${idempotencyKey}` })
        .select<HoldRow[]>('*')
        .first();

      if (again) return again;

      const settings = await this.settings.get(trx);
      const position = await this.position(trx, customer);
      const [hold] = await trx('sal_credit_holds')
        .withSchema(APP)
        .insert({
          customer_id: customerId,
          reason: dto.reason.trim(),
          amount_at_override: position.exposure,
          max_amount: dto.max_amount === undefined ? null : s4(dto.max_amount),
          overridden_by: user.claims.sub,
          expires_at: new Date(
            Date.now() + settings.override_valid_hours * 3_600_000,
          ),
          idempotency_key: `${user.claims.sub}:${idempotencyKey}`,
        })
        .returning<HoldRow[]>('*');

      await this.audit.record(
        {
          customerId,
          entityType: 'sal_credit_hold',
          entityId: hold.id,
          eventType: 'credit_hold_overridden',
          after: {
            reason: hold.reason,
            exposure: position.exposure,
            max_amount: hold.max_amount,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return hold;
    });
  }

  async listHolds(customerId: string): Promise<HoldRow[]> {
    await this.requireCustomer(this.db(), customerId);

    return this.db()('sal_credit_holds')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .orderBy('overridden_at', 'desc')
      .limit(100)
      .select<HoldRow[]>('*');
  }
}
