import {
  ConflictException,
  ForbiddenException,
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
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import { NotificationsService } from '../../notifications/notifications.service';

import type { ChequeActionDto, ListChequesQueryDto } from './dto/payment.dto';
import type { ChequeRow } from './orders.types';

const APP = 'app';

export const CHEQUE_ACTIONS = [
  'schedule-deposit',
  'deposit',
  'clear',
  'bounce',
  'replace',
  'write-off',
] as const;

export type ChequeAction = (typeof CHEQUE_ACTIONS)[number];

/* received -> pending_deposit -> deposited -> cleared | bounced -> replaced | written_off */
const TRANSITIONS: Record<ChequeAction, { from: string[]; to: string }> = {
  'schedule-deposit': { from: ['received'], to: 'pending_deposit' },
  deposit: { from: ['received', 'pending_deposit'], to: 'deposited' },
  clear: { from: ['deposited'], to: 'cleared' },
  bounce: { from: ['deposited'], to: 'bounced' },
  replace: { from: ['bounced'], to: 'replaced' },
  'write-off': { from: ['bounced'], to: 'written_off' },
};

/*
 * Cheques taken at the till. The cashier only receives them (in the
 * payment); the accountant moves them through the lifecycle. Clearing moves
 * the money to the bank; a bounce puts it back on the customer.
 */
@Injectable()
export class ChequesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly posting: PostingService,
    private readonly mappings: MappingsService,
    private readonly notifications: NotificationsService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private can(
    user: AuthenticatedUserContext,
    code: string,
    branchId: string,
  ): boolean {
    return hasPermissionForBranch(
      user.authorization.assignments,
      code,
      branchId,
    );
  }

  async list(
    query: ListChequesQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const q = this.db()('pos_cheques')
      .withSchema(APP)
      .orderBy('due_date')
      .limit(query.limit ?? 100);

    applyBranchScope(q, 'branch_id', scope);

    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
      void q.where('branch_id', query.branch_id);
    }

    if (query.status) void q.where('status', query.status);

    const rows = await q.select<ChequeRow[]>('*');

    return {
      items: rows.filter((r) => this.can(user, 'pos.cheque.view', r.branch_id)),
    };
  }

  async get(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    const cheque = await this.db()('pos_cheques')
      .withSchema(APP)
      .where({ id })
      .select<ChequeRow[]>('*')
      .first();

    if (!cheque) {
      throw new NotFoundException({
        code: 'POS_CHEQUE_NOT_FOUND',
        message: 'Cheque was not found.',
      });
    }

    assertBranchInScope(scope, cheque.branch_id);

    if (!this.can(user, 'pos.cheque.view', cheque.branch_id)) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot view cheques in this branch.',
      });
    }

    const events = await this.db()('pos_cheque_events')
      .withSchema(APP)
      .where({ cheque_id: id })
      .orderBy('created_at')
      .select('*');

    return { ...cheque, events };
  }

  async act(
    id: string,
    action: ChequeAction,
    dto: ChequeActionDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const userId = user.claims.sub;
    const rule = TRANSITIONS[action];

    if (action === 'replace' && !dto.replaced_by_cheque_no) {
      throw new UnprocessableEntityException({
        code: 'POS_CHEQUE_REPLACEMENT_REQUIRED',
        message: 'Give the number of the replacing cheque.',
      });
    }

    if (action === 'write-off' && !dto.note) {
      throw new UnprocessableEntityException({
        code: 'POS_CHEQUE_NOTE_REQUIRED',
        message: 'A write-off needs a note.',
      });
    }

    const state: { bounced: ChequeRow | null } = { bounced: null };

    await this.db().transaction(async (trx) => {
      const cheque = await trx('pos_cheques')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .select<ChequeRow[]>('*')
        .first();

      if (!cheque) {
        throw new NotFoundException({
          code: 'POS_CHEQUE_NOT_FOUND',
          message: 'Cheque was not found.',
        });
      }

      assertBranchInScope(scope, cheque.branch_id);

      if (!this.can(user, 'pos.cheque.manage', cheque.branch_id)) {
        throw new ForbiddenException({
          code: 'PERMISSION_DENIED',
          message: 'You cannot manage cheques in this branch.',
        });
      }

      if (!rule.from.includes(cheque.status)) {
        throw new ConflictException({
          code: 'POS_CHEQUE_STATUS_INVALID',
          message: `A ${cheque.status} cheque cannot be moved this way.`,
        });
      }

      let entryId: string | null = null;

      if (action === 'clear' || action === 'bounce') {
        entryId = await this.post(trx, cheque, action, userId);
      }

      await trx('pos_cheques')
        .withSchema(APP)
        .where({ id })
        .update({
          status: rule.to,
          status_changed_by: userId,
          status_changed_at: new Date(),
          replaced_by_cheque_no:
            action === 'replace' ? dto.replaced_by_cheque_no : null,
        });
      await trx('pos_cheque_events')
        .withSchema(APP)
        .insert({
          cheque_id: id,
          from_status: cheque.status,
          to_status: rule.to,
          actor_user_id: userId,
          note: dto.note ?? null,
          journal_entry_id: entryId,
        });

      if (action === 'bounce') {
        await this.registerBounce(trx, cheque, userId);
        state.bounced = cheque;
      }

      if (action === 'replace' || action === 'write-off') {
        await trx('pos_customer_debts')
          .withSchema(APP)
          .where({ cheque_id: id, status: 'open' })
          .update({
            status: action === 'replace' ? 'settled' : 'written_off',
            closed_at: new Date(),
          });
      }
    });

    if (state.bounced) await this.notifyBounce(state.bounced, userId);

    return this.get(id, user, scope);
  }

  /*
   * E2: a bounced cheque becomes an open debt of the customer (counted by
   * CreditService.balance) and the customer is blacklisted. The blacklist is
   * never lifted automatically, not even when the debt is closed.
   */
  private async registerBounce(
    trx: Knex.Transaction,
    cheque: ChequeRow,
    userId: string,
  ): Promise<void> {
    if (!cheque.customer_id) return;

    await trx('pos_customer_debts')
      .withSchema(APP)
      .insert({
        customer_id: cheque.customer_id,
        branch_id: cheque.branch_id,
        cheque_id: cheque.id,
        amount: new Decimal(cheque.amount).toFixed(4),
        reason: `bounced cheque ${cheque.cheque_no}`,
        created_by: userId,
      })
      .onConflict('cheque_id')
      .ignore();
    await trx('crm_customers')
      .withSchema(APP)
      .where({ id: cheque.customer_id, is_blacklisted: false })
      .update({
        is_blacklisted: true,
        blacklist_reason: `bounced cheque ${cheque.cheque_no}`,
        updated_at: new Date(),
        updated_by: userId,
      });
  }

  private async notifyBounce(cheque: ChequeRow, userId: string): Promise<void> {
    await this.notifications.notifySafe({
      type: 'pos.cheque_bounced',
      params: {
        cheque_no: cheque.cheque_no,
        bank_name: cheque.bank_name,
        amount: new Decimal(cheque.amount).toFixed(3),
        customer_id: cheque.customer_id,
      },
      entity: { kind: 'pos_cheque', id: cheque.id, label: cheque.cheque_no },
      branchId: cheque.branch_id,
      actorUserId: userId,
      recipients: {
        permissions: [
          { code: 'pos.cheque.manage', branchId: cheque.branch_id },
        ],
      },
      dedupeKey: `pos_cheque_bounced:${cheque.id}`,
    });
  }

  /* clear: Dr bank, Cr cheques under collection; bounce: Dr receivables */
  private async post(
    trx: Knex.Transaction,
    cheque: ChequeRow,
    action: 'clear' | 'bounce',
    userId: string,
  ): Promise<string> {
    const book = cheque.branch_id;
    const under = await this.mappings.resolveAccountId(
      'cheques_under_collection',
      book,
      trx,
    );
    const other = await this.mappings.resolveAccountId(
      action === 'clear' ? 'cash_main' : 'accounts_receivable',
      book,
      trx,
    );
    const amount = new Decimal(cheque.amount).toFixed(4);
    const description = `POS cheque ${cheque.cheque_no} (${cheque.bank_name}) ${action}`;
    const today = new Date().toISOString().slice(0, 10);
    const entry = await this.posting.postEntry(
      trx,
      {
        entry_date: today,
        entry_type: action === 'clear' ? 'receipt' : 'sale',
        description,
        source_module: 'pos',
        source_event_id: `${cheque.id}:${action}`,
        amounts_in: 'branch_currency',
        lines: [
          { account_id: other, branch_id: book, debit: amount, description },
          { account_id: under, branch_id: book, credit: amount, description },
        ],
      },
      userId,
    );

    return entry.id;
  }
}
