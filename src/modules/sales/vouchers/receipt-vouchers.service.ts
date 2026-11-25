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
import { AllocationsService } from '../allocations/allocations.service';
import type {
  AllocationResult,
  AllocationRow,
} from '../allocations/allocations.service';
import type { PostReceiptAllocationDto } from '../allocations/allocations.dto';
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
import type { VoidDocumentDto } from '../invoices/invoices.dto';
import { APP, PERM, TENDER_KEY } from '../sales.constants';
import type { ChequeAction, PaymentMethod } from '../sales.constants';

import { VoucherTypesService } from './voucher-types.service';
import type {
  ChequeActionDto,
  CreateReceiptDto,
  ListVouchersQueryDto,
  UpdateReceiptDto,
} from './vouchers.dto';
import type { ChequeEventRow, ReceiptRow } from './vouchers.types';

export interface ReceiptView extends ReceiptRow {
  type_code: string;
  customer_name: string;
  allocated_amount: string;
  unallocated_amount: string;
  allocations: AllocationRow[];
  cheque_events: ChequeEventRow[];
}

export interface ReceiptPostResult {
  voucher: ReceiptView;
  allocations: AllocationResult[];
  unallocated: string;
}

/* received -> pending_deposit -> deposited -> cleared | bounced -> replaced | written_off */
const TRANSITIONS: Record<ChequeAction, { from: string[]; to: string }> = {
  'schedule-deposit': { from: ['received'], to: 'pending_deposit' },
  deposit: { from: ['received', 'pending_deposit'], to: 'deposited' },
  clear: { from: ['deposited'], to: 'cleared' },
  bounce: { from: ['deposited'], to: 'bounced' },
  replace: { from: ['bounced'], to: 'replaced' },
  'write-off': { from: ['bounced'], to: 'written_off' },
};

export interface CustomerLite {
  id: string;
  status: string;
  legal_name_ar: string;
}

/*
 * FR-SAL-005 — receipt vouchers (money received from a corporate customer).
 * draft -> posted; a posted voucher is never edited, only voided by a
 * reversing voucher with a second user's approval (BR-SAL-08). Cheques run
 * the same lifecycle as the POS cheques (received -> ... -> cleared).
 */
@Injectable()
export class ReceiptVouchersService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly types: VoucherTypesService,
    private readonly ledger: SalLedgerService,
    private readonly audit: SalAuditService,
    private readonly idem: SalIdempotencyService,
    private readonly perms: SalPermsService,
    private readonly allocations: AllocationsService,
    private readonly journals: JournalEntriesService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ reads --------------------------- */

  async get(id: string, scope: DataScope | null): Promise<ReceiptView> {
    const row = await this.require(this.db(), id);

    if (scope) assertBranchInScope(scope, row.branch_id);

    return this.view(row);
  }

  async list(
    query: ListVouchersQueryDto,
    scope: DataScope,
  ): Promise<PageResult<ReceiptRow & { customer_name: string }>> {
    const { page, limit } = pageOf(query);
    const base = this.db()('sal_receipt_vouchers as r')
      .withSchema(APP)
      .join('sal_customers as c', 'c.id', 'r.customer_id');

    applyBranchScope(base, 'r.branch_id', scope);

    if (query.customer_id) base.where('r.customer_id', query.customer_id);
    if (query.branch_id) base.where('r.branch_id', query.branch_id);
    if (query.status) base.where('r.status', query.status);
    if (query.payment_method)
      base.where('r.payment_method', query.payment_method);
    if (query.cheque_status) base.where('r.cheque_status', query.cheque_status);
    if (query.from) base.where('r.voucher_date', '>=', query.from);
    if (query.to) base.where('r.voucher_date', '<=', query.to);
    if (query.q) {
      base.whereRaw('lower(r.voucher_no) LIKE ?', [
        `%${query.q.toLowerCase()}%`,
      ]);
    }

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('r.id as count');
    const items = await base
      .clone()
      .select<(ReceiptRow & { customer_name: string })[]>(
        'r.*',
        'c.legal_name_ar as customer_name',
      )
      .orderBy([
        { column: 'r.voucher_date', order: 'desc' },
        { column: 'r.voucher_no', order: 'desc' },
      ])
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* ------------------------------ create -------------------------- */

  async create(
    dto: CreateReceiptDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<ReceiptView> {
    assertBranchInScope(scope, dto.branch_id);

    if (dto.client_generated_id) {
      const again = await this.db()('sal_receipt_vouchers')
        .withSchema(APP)
        .where({ client_generated_id: dto.client_generated_id })
        .select<ReceiptRow[]>('*')
        .first();

      if (again) return this.view(again);
    }

    const date = dto.voucher_date ?? todayYmd();

    if (!isRealDate(date)) {
      throw unprocessable('INVALID_DATE', 'voucher_date must be a real date.');
    }

    const id = await this.db().transaction(async (trx) => {
      const customer = await this.requireCustomer(trx, dto.customer_id);

      if (customer.status === 'inactive') {
        throw conflict('SAL_CUSTOMER_INACTIVE', 'This customer is inactive.');
      }

      const currency = await this.branchCurrency(
        trx,
        dto.branch_id,
        dto.currency_code,
      );
      const type = await this.types.requireActive(
        trx,
        dto.voucher_type_code ?? 'RECEIPT',
        'receipt',
      );
      const isCheque = dto.payment_method === 'cheque';
      const voucherNo = await this.types.nextNumber(
        trx,
        type,
        dto.branch_id,
        date,
      );
      const [row] = await trx('sal_receipt_vouchers')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id,
          voucher_no: voucherNo,
          voucher_type_id: type.id,
          customer_id: dto.customer_id,
          voucher_date: date,
          amount: s4Limited(dto.amount),
          currency_code: currency,
          payment_method: dto.payment_method,
          reference: dto.reference ?? null,
          notes: dto.notes ?? null,
          cheque_no: isCheque ? (dto.cheque_no ?? null) : null,
          cheque_bank: isCheque ? (dto.cheque_bank ?? null) : null,
          cheque_drawer: isCheque ? (dto.cheque_drawer ?? null) : null,
          cheque_due_date: isCheque ? (dto.cheque_due_date ?? null) : null,
          client_generated_id: dto.client_generated_id ?? null,
          created_by: user.claims.sub,
        })
        .returning<ReceiptRow[]>('*');

      await this.audit.record(
        {
          customerId: dto.customer_id,
          entityType: 'sal_receipt_voucher',
          entityId: row.id,
          eventType: 'receipt_voucher_created',
          after: {
            voucher_no: row.voucher_no,
            amount: row.amount,
            method: row.payment_method,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return row.id;
    });

    return this.get(id, null);
  }

  async update(
    id: string,
    dto: UpdateReceiptDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<ReceiptView> {
    await this.db().transaction(async (trx) => {
      const row = await this.lock(trx, id);

      assertBranchInScope(scope, row.branch_id);
      this.assertDraft(row);

      const method = dto.payment_method ?? row.payment_method;
      const isCheque = method === 'cheque';

      if (dto.voucher_date && !isRealDate(dto.voucher_date)) {
        throw unprocessable(
          'INVALID_DATE',
          'voucher_date must be a real date.',
        );
      }

      await trx('sal_receipt_vouchers')
        .withSchema(APP)
        .where({ id })
        .update({
          voucher_date: dto.voucher_date ?? row.voucher_date,
          amount: dto.amount === undefined ? row.amount : s4Limited(dto.amount),
          payment_method: method,
          reference: dto.reference ?? row.reference,
          notes: dto.notes ?? row.notes,
          cheque_no: isCheque ? (dto.cheque_no ?? row.cheque_no) : null,
          cheque_bank: isCheque ? (dto.cheque_bank ?? row.cheque_bank) : null,
          cheque_drawer: isCheque
            ? (dto.cheque_drawer ?? row.cheque_drawer)
            : null,
          cheque_due_date: isCheque
            ? (dto.cheque_due_date ?? row.cheque_due_date)
            : null,
          updated_at: trx.fn.now(),
        });
      await this.audit.record(
        {
          customerId: row.customer_id,
          entityType: 'sal_receipt_voucher',
          entityId: id,
          eventType: 'receipt_voucher_updated',
          before: { amount: row.amount, method: row.payment_method },
          after: { amount: dto.amount ?? row.amount, method },
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    return this.get(id, null);
  }

  async cancel(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<ReceiptView> {
    await this.db().transaction(async (trx) => {
      const row = await this.lock(trx, id);

      assertBranchInScope(scope, row.branch_id);
      this.assertDraft(row);
      await trx('sal_receipt_vouchers')
        .withSchema(APP)
        .where({ id })
        .update({ status: 'cancelled', updated_at: trx.fn.now() });
      await this.audit.record(
        {
          customerId: row.customer_id,
          entityType: 'sal_receipt_voucher',
          entityId: id,
          eventType: 'receipt_voucher_cancelled',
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
    dto: PostReceiptAllocationDto,
    key: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<ReceiptPostResult> {
    return this.idem.run(
      key,
      'sal.receipt.post',
      user.claims.sub,
      { id, dto },
      () => this.postNow(id, dto, user, scope),
    );
  }

  private async postNow(
    id: string,
    dto: PostReceiptAllocationDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<ReceiptPostResult> {
    const userId = user.claims.sub;
    const results: AllocationResult[] = [];
    let left = '0.0000';

    await this.db().transaction(async (trx) => {
      const row = await this.lock(trx, id);

      assertBranchInScope(scope, row.branch_id);

      if (row.status === 'posted') return;

      this.assertDraft(row);

      if (row.payment_method === 'cheque') {
        if (!row.cheque_no || !row.cheque_bank || !row.cheque_due_date) {
          throw unprocessable(
            'SAL_CHEQUE_DETAILS_REQUIRED',
            'A cheque receipt needs the cheque number, bank and due date.',
          );
        }

        const dup = await trx('sal_receipt_vouchers')
          .withSchema(APP)
          .where({ cheque_no: row.cheque_no, cheque_bank: row.cheque_bank })
          .whereNot({ id })
          .whereIn('status', ['posted', 'reversed'])
          .andWhere((builder) => {
            void builder
              .whereNull('cheque_status')
              .orWhereNot({ cheque_status: 'replaced' });
          })
          .select<{ id: string }[]>('id')
          .first();

        if (dup) {
          throw conflict(
            'SAL_CHEQUE_DUPLICATE',
            'A receipt with this cheque number and bank already exists.',
            { voucher_id: dup.id },
          );
        }
      }

      const type = await this.types.byId(trx, row.voucher_type_id);
      const method = row.payment_method as PaymentMethod;
      const entryId = await this.ledger.post(
        trx,
        {
          entryDate: row.voucher_date,
          entryType: 'receipt',
          description: `Receipt voucher ${row.voucher_no}`,
          sourceEventId: `sal_receipt:${id}`,
          branchId: row.branch_id,
          lines: [
            {
              key: TENDER_KEY[method],
              side: 'debit',
              amount: dec(row.amount),
              description: row.voucher_no,
            },
            {
              key: type.counter_mapping_key,
              side: 'credit',
              amount: dec(row.amount),
              description: row.voucher_no,
            },
          ],
        },
        userId,
      );

      await trx('sal_receipt_vouchers')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'posted',
          posted_at: trx.fn.now(),
          posted_by: userId,
          journal_entry_id: entryId,
          cheque_status: row.payment_method === 'cheque' ? 'received' : null,
          updated_at: trx.fn.now(),
        });

      if (row.payment_method === 'cheque') {
        await trx('sal_cheque_events').withSchema(APP).insert({
          receipt_voucher_id: id,
          from_status: null,
          to_status: 'received',
          actor_user_id: userId,
          journal_entry_id: entryId,
        });
      }

      await this.audit.record(
        {
          customerId: row.customer_id,
          entityType: 'sal_receipt_voucher',
          entityId: id,
          eventType: 'receipt_voucher_posted',
          after: {
            voucher_no: row.voucher_no,
            amount: row.amount,
            entry: entryId,
          },
          actorUserId: userId,
        },
        trx,
      );

      /* optional: spend it on invoices straight away */
      if (type.counter_mapping_key === 'accounts_receivable') {
        const lite = await this.allocations.lockReceipt(trx, id);

        if (dto.allocations && dto.allocations.length > 0) {
          results.push(
            ...(await this.allocations.manyWithin(
              trx,
              lite,
              dto.allocations,
              userId,
            )),
          );
        }

        if (dto.auto_allocate) {
          const fifo = await this.allocations.fifoWithin(
            trx,
            lite,
            null,
            userId,
          );

          results.push(...fifo.allocations);
        }

        left = s4(await this.allocations.unallocated(trx, id, row.amount));
      }
    });

    const voucher = await this.get(id, null);

    return { voucher, allocations: results, unallocated: left };
  }

  /* ------------------------------- void --------------------------- */

  async voidVoucher(
    id: string,
    dto: VoidDocumentDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<ReceiptView> {
    const row = await this.require(this.db(), id);

    assertBranchInScope(scope, row.branch_id);

    if (row.status !== 'posted' || row.is_reversal) {
      throw conflict(
        'SAL_RECEIPT_STATUS_INVALID',
        'Only a posted receipt can be voided.',
        {
          status: row.status,
        },
      );
    }

    if (row.cheque_status === 'cleared') {
      throw conflict(
        'SAL_CHEQUE_CLEARED',
        'The cheque was cleared into the bank; the money cannot be voided here.',
      );
    }

    await this.assertApprover(dto.approved_by, user, row.branch_id);

    const reversal = await this.journals.reverseEntry(
      row.journal_entry_id as string,
      { reason: dto.reason },
      user,
    );

    await this.db().transaction(async (trx) => {
      const locked = await this.lock(trx, id);

      if (locked.status !== 'posted') {
        throw conflict(
          'SAL_RECEIPT_STATUS_INVALID',
          'The voucher changed meanwhile.',
        );
      }

      await this.allocations.voidAllOfReceipt(
        trx,
        id,
        `Receipt voided: ${dto.reason}`,
        user.claims.sub,
      );

      const type = await this.types.byId(trx, locked.voucher_type_id);
      const today = todayYmd();
      const voucherNo = await this.types.nextNumber(
        trx,
        type,
        locked.branch_id,
        today,
      );
      const [rev] = await trx('sal_receipt_vouchers')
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
          status: 'posted',
          reference: locked.voucher_no,
          notes: `Reversal of ${locked.voucher_no}: ${dto.reason}`.slice(
            0,
            500,
          ),
          is_reversal: true,
          reverses_voucher_id: id,
          journal_entry_id: reversal.id,
          posted_at: trx.fn.now(),
          posted_by: user.claims.sub,
          created_by: user.claims.sub,
        })
        .returning<ReceiptRow[]>('*');

      await trx('sal_receipt_vouchers').withSchema(APP).where({ id }).update({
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
          entityType: 'sal_receipt_voucher',
          entityId: id,
          eventType: 'receipt_voucher_voided',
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

  /* ----------------------------- cheques -------------------------- */

  async chequeAction(
    id: string,
    action: ChequeAction,
    dto: ChequeActionDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<ReceiptView> {
    const rule = TRANSITIONS[action];

    if (action === 'replace' && !dto.replaced_by_cheque_no) {
      throw unprocessable(
        'SAL_CHEQUE_REPLACEMENT_REQUIRED',
        'A replacement needs the number of the new cheque.',
      );
    }

    if (action === 'write-off' && !dto.note) {
      throw unprocessable(
        'SAL_CHEQUE_NOTE_REQUIRED',
        'A write-off needs a note.',
      );
    }

    await this.db().transaction(async (trx) => {
      const row = await this.lock(trx, id);

      assertBranchInScope(scope, row.branch_id);

      if (!this.perms.can(user, PERM.chequeManage, row.branch_id)) {
        throw forbidden(
          'PERMISSION_DENIED',
          'You cannot manage cheques in this branch.',
        );
      }

      const live =
        row.status === 'posted' ||
        (row.status === 'reversed' && row.cheque_status === 'bounced');

      if (row.payment_method !== 'cheque' || !live || !row.cheque_status) {
        throw conflict(
          'SAL_NOT_A_LIVE_CHEQUE',
          'This voucher is not a live cheque receipt.',
        );
      }

      if (!rule.from.includes(row.cheque_status)) {
        throw conflict(
          'SAL_CHEQUE_STATUS_INVALID',
          `A ${row.cheque_status} cheque cannot be moved this way.`,
          { status: row.cheque_status },
        );
      }

      const type = await this.types.byId(trx, row.voucher_type_id);
      let entryId: string | null = null;

      if (action === 'clear' || action === 'bounce') {
        entryId = await this.ledger.post(
          trx,
          {
            entryDate: todayYmd(),
            entryType: action === 'clear' ? 'receipt' : 'sale',
            description: `Cheque ${row.cheque_no ?? ''} (${row.cheque_bank ?? ''}) ${action}`,
            sourceEventId: `sal_cheque:${id}:${action}`,
            branchId: row.branch_id,
            lines: [
              {
                key:
                  action === 'clear' ? 'cash_main' : type.counter_mapping_key,
                side: 'debit',
                amount: dec(row.amount),
                description: row.voucher_no,
              },
              {
                key: 'cheques_under_collection',
                side: 'credit',
                amount: dec(row.amount),
                description: row.voucher_no,
              },
            ],
          },
          user.claims.sub,
        );
      }

      const patch: Record<string, unknown> = {
        cheque_status: rule.to,
        updated_at: trx.fn.now(),
      };

      if (action === 'bounce') {
        /* the money never came: the debt is open again */
        await this.allocations.voidAllOfReceipt(
          trx,
          id,
          'Cheque bounced',
          user.claims.sub,
        );
        patch.status = 'reversed';
        patch.voided_at = trx.fn.now();
        patch.voided_by = user.claims.sub;
        patch.void_reason = 'Cheque bounced';
      }

      await trx('sal_receipt_vouchers')
        .withSchema(APP)
        .where({ id })
        .update(patch);
      await trx('sal_cheque_events')
        .withSchema(APP)
        .insert({
          receipt_voucher_id: id,
          from_status: row.cheque_status,
          to_status: rule.to,
          actor_user_id: user.claims.sub,
          note: dto.note ?? dto.replaced_by_cheque_no ?? null,
          journal_entry_id: entryId,
        });
      await this.audit.record(
        {
          customerId: row.customer_id,
          entityType: 'sal_receipt_voucher',
          entityId: id,
          eventType: `cheque_${action.replace('-', '_')}`,
          before: { cheque_status: row.cheque_status },
          after: { cheque_status: rule.to, entry: entryId },
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    return this.get(id, null);
  }

  /* ----------------------------- helpers -------------------------- */

  async require(db: Knex | Knex.Transaction, id: string): Promise<ReceiptRow> {
    const row = await db('sal_receipt_vouchers')
      .withSchema(APP)
      .where({ id })
      .select<ReceiptRow[]>('*')
      .first();

    if (!row)
      throw notFound('SAL_RECEIPT_NOT_FOUND', 'Receipt voucher was not found.');

    return row;
  }

  private async lock(trx: Knex.Transaction, id: string): Promise<ReceiptRow> {
    const row = await trx('sal_receipt_vouchers')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<ReceiptRow[]>('*')
      .first();

    if (!row)
      throw notFound('SAL_RECEIPT_NOT_FOUND', 'Receipt voucher was not found.');

    return row;
  }

  private assertDraft(row: ReceiptRow): void {
    if (row.status !== 'draft') {
      throw conflict(
        'SAL_RECEIPT_NOT_EDITABLE',
        row.status === 'posted'
          ? 'A posted voucher cannot be edited; void it and enter a new one.'
          : `A ${row.status} voucher cannot be changed.`,
        { status: row.status },
      );
    }
  }

  private async requireCustomer(
    trx: Knex.Transaction,
    id: string,
  ): Promise<CustomerLite> {
    const row = await trx('sal_customers')
      .withSchema(APP)
      .where({ id })
      .select<CustomerLite[]>('id', 'status', 'legal_name_ar')
      .first();

    if (!row)
      throw notFound('SAL_CUSTOMER_NOT_FOUND', 'Customer was not found.');

    return row;
  }

  private async branchCurrency(
    trx: Knex.Transaction,
    branchId: string,
    requested: string | undefined,
  ): Promise<string> {
    const branch = await trx('branches')
      .withSchema(APP)
      .where({ id: branchId })
      .select<{ currency_code: string }[]>('currency_code')
      .first();

    if (!branch) throw notFound('BRANCH_NOT_FOUND', 'Branch was not found.');

    if (requested && requested.toUpperCase() !== branch.currency_code) {
      throw unprocessable(
        'SAL_CURRENCY_MISMATCH',
        'A voucher is issued in the currency of its branch.',
        { branch_currency: branch.currency_code },
      );
    }

    return branch.currency_code;
  }

  private async assertApprover(
    approverId: string,
    user: AuthenticatedUserContext,
    branchId: string,
  ): Promise<void> {
    if (approverId === user.claims.sub) {
      throw unprocessable(
        'SAL_APPROVER_MUST_DIFFER',
        'The approval must come from another user.',
      );
    }

    if (
      !(await this.perms.userHas(
        this.db(),
        approverId,
        PERM.receiptVoidApprove,
        branchId,
      ))
    ) {
      throw unprocessable(
        'SAL_APPROVER_NOT_ALLOWED',
        'The selected approver does not hold the approval permission.',
      );
    }
  }

  private async view(row: ReceiptRow): Promise<ReceiptView> {
    const db = this.db();
    const [type, customer, allocs, events] = await Promise.all([
      this.types.byId(db, row.voucher_type_id),
      db('sal_customers')
        .withSchema(APP)
        .where({ id: row.customer_id })
        .select<{ legal_name_ar: string }[]>('legal_name_ar')
        .first(),
      db('sal_payment_allocations')
        .withSchema(APP)
        .where({ receipt_voucher_id: row.id })
        .orderBy('allocated_at', 'asc')
        .select<AllocationRow[]>('*'),
      db('sal_cheque_events')
        .withSchema(APP)
        .where({ receipt_voucher_id: row.id })
        .orderBy('created_at', 'asc')
        .select<ChequeEventRow[]>('*'),
    ]);
    const allocated = allocs
      .filter((a) => a.voided_at === null)
      .reduce((sum, a) => sum.plus(a.allocated_amount), dec(0));
    const live = row.status === 'posted' && !row.is_reversal;

    return {
      ...row,
      type_code: type.code,
      customer_name: customer?.legal_name_ar ?? '',
      allocated_amount: s4(allocated),
      unallocated_amount: s4(live ? dec(row.amount).minus(allocated) : 0),
      allocations: allocs,
      cheque_events: events,
    };
  }
}
