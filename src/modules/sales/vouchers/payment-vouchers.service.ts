import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import { SalAuditService } from '../common/sal-audit.service';
import {
  conflict,
  forbidden,
  notFound,
  unprocessable,
} from '../common/sal-errors';
import { SalIdempotencyService } from '../common/sal-idempotency.service';
import { SalLedgerService } from '../common/sal-ledger.service';
import { dec, isRealDate, s4, s4Limited, todayYmd } from '../common/sal-money';
import { pageOf } from '../common/sal-paging';
import type { PageResult } from '../common/sal-paging';
import { SalPermsService } from '../common/sal-perms.service';
import { SalCreditService } from '../customers/credit.service';
import type { VoidDocumentDto } from '../invoices/invoices.dto';
import { APP, PAYOUT_KEY, PERM } from '../sales.constants';
import type { PaymentMethod } from '../sales.constants';

import { VoucherTypesService } from './voucher-types.service';
import type { VoucherTypeRow } from './voucher-types.service';
import type {
  CreatePaymentVoucherDto,
  ListVouchersQueryDto,
} from './vouchers.dto';
import type { PaymentVoucherRow } from './vouchers.types';

export interface PaymentVoucherView extends PaymentVoucherRow {
  type_code: string;
  counter_mapping_key: string;
  customer_name: string;
}

export interface CreditNoteLite {
  id: string;
  customer_id: string;
  status: string;
  currency_code: string;
  total_amount: string;
  applied_amount: string;
  refunded_amount: string;
}

export interface CustomerLite {
  id: string;
  status: string;
}

/*
 * FR-SAL-006 — payment vouchers (money paid back to a corporate customer:
 * refund of credit, refund of a deposit, compensation). Over the type's
 * auto-approve limit a second user must approve before posting.
 */
@Injectable()
export class PaymentVouchersService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly types: VoucherTypesService,
    private readonly ledger: SalLedgerService,
    private readonly audit: SalAuditService,
    private readonly idem: SalIdempotencyService,
    private readonly perms: SalPermsService,
    private readonly credit: SalCreditService,
    private readonly journals: JournalEntriesService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ reads --------------------------- */

  async get(id: string, scope: DataScope | null): Promise<PaymentVoucherView> {
    const row = await this.require(this.db(), id);

    if (scope) assertBranchInScope(scope, row.branch_id);

    return this.view(row);
  }

  async list(
    query: ListVouchersQueryDto,
    scope: DataScope,
  ): Promise<PageResult<PaymentVoucherRow & { customer_name: string }>> {
    const { page, limit } = pageOf(query);
    const base = this.db()('sal_payment_vouchers as p')
      .withSchema(APP)
      .join('sal_customers as c', 'c.id', 'p.customer_id');

    applyBranchScope(base, 'p.branch_id', scope);

    if (query.customer_id) base.where('p.customer_id', query.customer_id);
    if (query.branch_id) base.where('p.branch_id', query.branch_id);
    if (query.status) base.where('p.status', query.status);
    if (query.payment_method)
      base.where('p.payment_method', query.payment_method);
    if (query.from) base.where('p.voucher_date', '>=', query.from);
    if (query.to) base.where('p.voucher_date', '<=', query.to);
    if (query.q) {
      base.whereRaw('lower(p.voucher_no) LIKE ?', [
        `%${query.q.toLowerCase()}%`,
      ]);
    }

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('p.id as count');
    const items = await base
      .clone()
      .select<(PaymentVoucherRow & { customer_name: string })[]>(
        'p.*',
        'c.legal_name_ar as customer_name',
      )
      .orderBy([
        { column: 'p.voucher_date', order: 'desc' },
        { column: 'p.voucher_no', order: 'desc' },
      ])
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* ------------------------------ create -------------------------- */

  async create(
    dto: CreatePaymentVoucherDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<PaymentVoucherView> {
    assertBranchInScope(scope, dto.branch_id);

    if (dto.client_generated_id) {
      const again = await this.db()('sal_payment_vouchers')
        .withSchema(APP)
        .where({ client_generated_id: dto.client_generated_id })
        .select<PaymentVoucherRow[]>('*')
        .first();

      if (again) return this.view(again);
    }

    const date = dto.voucher_date ?? todayYmd();

    if (!isRealDate(date)) {
      throw unprocessable('INVALID_DATE', 'voucher_date must be a real date.');
    }

    const id = await this.db().transaction(async (trx) => {
      const customer = await trx('sal_customers')
        .withSchema(APP)
        .where({ id: dto.customer_id })
        .select<CustomerLite[]>('id', 'status')
        .first();

      if (!customer)
        throw notFound('SAL_CUSTOMER_NOT_FOUND', 'Customer was not found.');

      const branch = await trx('branches')
        .withSchema(APP)
        .where({ id: dto.branch_id })
        .select<{ currency_code: string }[]>('currency_code')
        .first();

      if (!branch) throw notFound('BRANCH_NOT_FOUND', 'Branch was not found.');

      if (
        dto.currency_code &&
        dto.currency_code.toUpperCase() !== branch.currency_code
      ) {
        throw unprocessable(
          'SAL_CURRENCY_MISMATCH',
          'A voucher is issued in the currency of its branch.',
          { branch_currency: branch.currency_code },
        );
      }

      const type = await this.types.requireActive(
        trx,
        dto.voucher_type_code ?? 'REFUND',
        'payment',
      );

      if (dto.credit_note_id) {
        if (type.counter_mapping_key !== 'accounts_receivable') {
          throw unprocessable(
            'SAL_VOUCHER_TYPE_INVALID',
            'Only a refund type can pay back a credit note.',
          );
        }

        const cn = await this.creditNote(trx, dto.credit_note_id);

        if (cn.customer_id !== dto.customer_id) {
          throw unprocessable(
            'SAL_CREDIT_NOTE_CUSTOMER_MISMATCH',
            'The credit note belongs to another customer.',
          );
        }
      }

      const voucherNo = await this.types.nextNumber(
        trx,
        type,
        dto.branch_id,
        date,
      );
      const [row] = await trx('sal_payment_vouchers')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id,
          voucher_no: voucherNo,
          voucher_type_id: type.id,
          customer_id: dto.customer_id,
          voucher_date: date,
          amount: s4Limited(dto.amount),
          currency_code: branch.currency_code,
          payment_method: dto.payment_method,
          reason: dto.reason,
          reference: dto.reference ?? null,
          credit_note_id: dto.credit_note_id ?? null,
          client_generated_id: dto.client_generated_id ?? null,
          created_by: user.claims.sub,
        })
        .returning<PaymentVoucherRow[]>('*');

      await this.audit.record(
        {
          customerId: dto.customer_id,
          entityType: 'sal_payment_voucher',
          entityId: row.id,
          eventType: 'payment_voucher_created',
          after: {
            voucher_no: row.voucher_no,
            amount: row.amount,
            type: type.code,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return row.id;
    });

    return this.get(id, null);
  }

  async cancel(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<PaymentVoucherView> {
    await this.db().transaction(async (trx) => {
      const row = await this.lock(trx, id);

      assertBranchInScope(scope, row.branch_id);

      if (!['draft', 'pending_approval', 'approved'].includes(row.status)) {
        throw conflict(
          'SAL_PAYMENT_STATUS_INVALID',
          `A ${row.status} voucher cannot be cancelled.`,
          {
            status: row.status,
          },
        );
      }

      await trx('sal_payment_vouchers')
        .withSchema(APP)
        .where({ id })
        .update({ status: 'cancelled', updated_at: trx.fn.now() });
      await this.audit.record(
        {
          customerId: row.customer_id,
          entityType: 'sal_payment_voucher',
          entityId: id,
          eventType: 'payment_voucher_cancelled',
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    return this.get(id, null);
  }

  /* ----------------------------- approve -------------------------- */

  async approve(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<PaymentVoucherView> {
    await this.db().transaction(async (trx) => {
      const row = await this.lock(trx, id);

      assertBranchInScope(scope, row.branch_id);

      if (row.status !== 'pending_approval') {
        throw conflict(
          'SAL_PAYMENT_STATUS_INVALID',
          'Only a voucher waiting for approval can be approved.',
          {
            status: row.status,
          },
        );
      }

      if (row.created_by === user.claims.sub) {
        throw unprocessable(
          'SAL_APPROVER_MUST_DIFFER',
          'The approval must come from another user.',
        );
      }

      if (!this.perms.can(user, PERM.paymentApprove, row.branch_id)) {
        throw forbidden(
          'PERMISSION_DENIED',
          'You cannot approve payments in this branch.',
        );
      }

      await trx('sal_payment_vouchers').withSchema(APP).where({ id }).update({
        status: 'approved',
        approved_by: user.claims.sub,
        approved_at: trx.fn.now(),
        updated_at: trx.fn.now(),
      });
      await this.audit.record(
        {
          customerId: row.customer_id,
          entityType: 'sal_payment_voucher',
          entityId: id,
          eventType: 'payment_voucher_approved',
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    return this.get(id, null);
  }

  /* ------------------------------- post --------------------------- */

  async post(
    id: string,
    key: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<PaymentVoucherView> {
    return this.idem.run(
      key,
      'sal.payment.post',
      user.claims.sub,
      { id },
      async () => {
        await this.postNow(id, user, scope);

        return this.get(id, null);
      },
    );
  }

  private async postNow(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<void> {
    const userId = user.claims.sub;

    await this.db().transaction(async (trx) => {
      const row = await this.lock(trx, id);

      assertBranchInScope(scope, row.branch_id);

      if (row.status === 'posted') return;

      if (!['draft', 'approved'].includes(row.status)) {
        throw conflict(
          'SAL_PAYMENT_STATUS_INVALID',
          `A ${row.status} voucher cannot be posted.`,
          {
            status: row.status,
          },
        );
      }

      const type = await this.types.byId(trx, row.voucher_type_id);
      const amount = dec(row.amount);

      if (row.status === 'draft' && amount.gt(type.auto_approve_max_amount)) {
        await trx('sal_payment_vouchers').withSchema(APP).where({ id }).update({
          status: 'pending_approval',
          submitted_at: trx.fn.now(),
          updated_at: trx.fn.now(),
        });
        await this.audit.record(
          {
            customerId: row.customer_id,
            entityType: 'sal_payment_voucher',
            entityId: id,
            eventType: 'payment_voucher_submitted',
            after: { amount: row.amount, limit: type.auto_approve_max_amount },
            actorUserId: userId,
          },
          trx,
        );

        return;
      }

      await this.assertFunds(trx, row, type);

      const method = row.payment_method as PaymentMethod;
      const entryId = await this.ledger.post(
        trx,
        {
          entryDate: row.voucher_date,
          entryType: 'payment',
          description: `Payment voucher ${row.voucher_no}`,
          sourceEventId: `sal_payment:${id}`,
          branchId: row.branch_id,
          lines: [
            {
              key: type.counter_mapping_key,
              side: 'debit',
              amount,
              description: row.voucher_no,
            },
            {
              key: PAYOUT_KEY[method],
              side: 'credit',
              amount,
              description: row.voucher_no,
            },
          ],
        },
        userId,
      );

      if (row.credit_note_id) {
        await trx('sal_credit_notes')
          .withSchema(APP)
          .where({ id: row.credit_note_id })
          .update({
            refunded_amount: trx.raw('refunded_amount + ?', [row.amount]),
          });
      }

      await trx('sal_payment_vouchers').withSchema(APP).where({ id }).update({
        status: 'posted',
        posted_at: trx.fn.now(),
        posted_by: userId,
        journal_entry_id: entryId,
        updated_at: trx.fn.now(),
      });
      await this.audit.record(
        {
          customerId: row.customer_id,
          entityType: 'sal_payment_voucher',
          entityId: id,
          eventType: 'payment_voucher_posted',
          after: {
            voucher_no: row.voucher_no,
            amount: row.amount,
            entry: entryId,
          },
          actorUserId: userId,
        },
        trx,
      );
    });
  }

  /* ------------------------------- void --------------------------- */

  async voidVoucher(
    id: string,
    dto: VoidDocumentDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<PaymentVoucherView> {
    const row = await this.require(this.db(), id);

    assertBranchInScope(scope, row.branch_id);

    if (row.status !== 'posted' || row.is_reversal) {
      throw conflict(
        'SAL_PAYMENT_STATUS_INVALID',
        'Only a posted payment can be voided.',
        {
          status: row.status,
        },
      );
    }

    if (dto.approved_by === user.claims.sub) {
      throw unprocessable(
        'SAL_APPROVER_MUST_DIFFER',
        'The approval must come from another user.',
      );
    }

    if (
      !(await this.perms.userHas(
        this.db(),
        dto.approved_by,
        PERM.paymentVoidApprove,
        row.branch_id,
      ))
    ) {
      throw unprocessable(
        'SAL_APPROVER_NOT_ALLOWED',
        'The selected approver does not hold the approval permission.',
      );
    }

    const reversal = await this.journals.reverseEntry(
      row.journal_entry_id as string,
      { reason: dto.reason },
      user,
    );

    await this.db().transaction(async (trx) => {
      const locked = await this.lock(trx, id);

      if (locked.status !== 'posted') {
        throw conflict(
          'SAL_PAYMENT_STATUS_INVALID',
          'The voucher changed meanwhile.',
        );
      }

      const type = await this.types.byId(trx, locked.voucher_type_id);
      const today = todayYmd();
      const voucherNo = await this.types.nextNumber(
        trx,
        type,
        locked.branch_id,
        today,
      );
      const [rev] = await trx('sal_payment_vouchers')
        .withSchema(APP)
        .insert({
          branch_id: locked.branch_id,
          voucher_no: voucherNo,
          voucher_type_id: locked.voucher_type_id,
          customer_id: locked.customer_id,
          voucher_date: today,
          amount: locked.amount,
          currency_code: locked.currency_code,
          payment_method: locked.payment_method,
          reason: `Reversal of ${locked.voucher_no}`,
          reference: locked.voucher_no,
          credit_note_id: locked.credit_note_id,
          status: 'posted',
          is_reversal: true,
          reverses_voucher_id: id,
          journal_entry_id: reversal.id,
          posted_at: trx.fn.now(),
          posted_by: user.claims.sub,
          created_by: user.claims.sub,
        })
        .returning<PaymentVoucherRow[]>('*');

      if (locked.credit_note_id) {
        await trx('sal_credit_notes')
          .withSchema(APP)
          .where({ id: locked.credit_note_id })
          .update({
            refunded_amount: trx.raw('refunded_amount - ?', [locked.amount]),
          });
      }

      await trx('sal_payment_vouchers').withSchema(APP).where({ id }).update({
        status: 'reversed',
        reversed_by: rev.id,
        voided_at: trx.fn.now(),
        voided_by: user.claims.sub,
        void_reason: dto.reason,
        void_approved_by: dto.approved_by,
        updated_at: trx.fn.now(),
      });
      await this.audit.record(
        {
          customerId: locked.customer_id,
          entityType: 'sal_payment_voucher',
          entityId: id,
          eventType: 'payment_voucher_voided',
          after: {
            reason: dto.reason,
            approved_by: dto.approved_by,
            reversal_voucher: rev.voucher_no,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    return this.get(id, null);
  }

  /* ----------------------------- helpers -------------------------- */

  async require(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<PaymentVoucherRow> {
    const row = await db('sal_payment_vouchers')
      .withSchema(APP)
      .where({ id })
      .select<PaymentVoucherRow[]>('*')
      .first();

    if (!row)
      throw notFound('SAL_PAYMENT_NOT_FOUND', 'Payment voucher was not found.');

    return row;
  }

  private async lock(
    trx: Knex.Transaction,
    id: string,
  ): Promise<PaymentVoucherRow> {
    const row = await trx('sal_payment_vouchers')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<PaymentVoucherRow[]>('*')
      .first();

    if (!row)
      throw notFound('SAL_PAYMENT_NOT_FOUND', 'Payment voucher was not found.');

    return row;
  }

  private async creditNote(
    trx: Knex.Transaction,
    id: string,
    forUpdate = false,
  ): Promise<CreditNoteLite> {
    const query = trx('sal_credit_notes').withSchema(APP).where({ id });

    if (forUpdate) query.forUpdate();

    const cn = await query
      .select<CreditNoteLite[]>(
        'id',
        'customer_id',
        'status',
        'currency_code',
        'total_amount',
        'applied_amount',
        'refunded_amount',
      )
      .first();

    if (!cn)
      throw notFound('SAL_CREDIT_NOTE_NOT_FOUND', 'Credit note was not found.');

    return cn;
  }

  /*
   * What the money may be paid out of: the unused part of a credit note, the
   * deposit balance, or (a plain refund / compensation) the credit limit.
   */
  private async assertFunds(
    trx: Knex.Transaction,
    row: PaymentVoucherRow,
    type: VoucherTypeRow,
  ): Promise<void> {
    const amount = dec(row.amount);

    if (row.credit_note_id) {
      const cn = await this.creditNote(trx, row.credit_note_id, true);

      if (cn.status !== 'posted') {
        throw unprocessable(
          'SAL_CREDIT_NOTE_NOT_POSTED',
          'The credit note is not posted.',
        );
      }

      const free = dec(cn.total_amount)
        .minus(cn.applied_amount)
        .minus(cn.refunded_amount);

      if (amount.gt(free)) {
        throw unprocessable(
          'SAL_REFUND_EXCEEDS_CREDIT',
          'The refund is more than the unused credit of the credit note.',
          { available: s4(free) },
        );
      }

      return;
    }

    if (type.counter_mapping_key === 'customer_deposits') {
      const result = await trx.raw<{ rows: { balance: string }[] }>(
        `
        SELECT CAST(
          COALESCE((SELECT SUM(r.amount) FROM ${APP}.sal_receipt_vouchers r
                     JOIN ${APP}.sal_voucher_types t ON t.id = r.voucher_type_id
                    WHERE r.customer_id = ? AND r.status = 'posted' AND r.is_reversal = false
                      AND r.currency_code = ? AND t.counter_mapping_key = 'customer_deposits'), 0)
          - COALESCE((SELECT SUM(p.amount) FROM ${APP}.sal_payment_vouchers p
                     JOIN ${APP}.sal_voucher_types t ON t.id = p.voucher_type_id
                    WHERE p.customer_id = ? AND p.status = 'posted' AND p.is_reversal = false
                      AND p.currency_code = ? AND p.id <> ?
                      AND t.counter_mapping_key = 'customer_deposits'), 0)
          AS text) AS balance
        `,
        [
          row.customer_id,
          row.currency_code,
          row.customer_id,
          row.currency_code,
          row.id,
        ],
      );
      const balance = dec(result.rows[0]?.balance);

      if (amount.gt(balance)) {
        throw unprocessable(
          'SAL_REFUND_EXCEEDS_DEPOSIT',
          'The refund is more than the deposit balance of the customer.',
          { available: s4(balance) },
        );
      }

      return;
    }

    if (type.counter_mapping_key === 'accounts_receivable') {
      /* paying out against the receivable raises what the customer owes */
      await this.credit.assertCanSell(trx, {
        customerId: row.customer_id,
        additional: amount,
        branchId: row.branch_id,
        documentType: 'payment_voucher',
        documentId: row.id,
      });
    }
  }

  private async view(row: PaymentVoucherRow): Promise<PaymentVoucherView> {
    const db = this.db();
    const [type, customer] = await Promise.all([
      this.types.byId(db, row.voucher_type_id),
      db('sal_customers')
        .withSchema(APP)
        .where({ id: row.customer_id })
        .select<{ legal_name_ar: string }[]>('legal_name_ar')
        .first(),
    ]);

    return {
      ...row,
      type_code: type.code,
      counter_mapping_key: type.counter_mapping_key,
      customer_name: customer?.legal_name_ar ?? '',
    };
  }
}
