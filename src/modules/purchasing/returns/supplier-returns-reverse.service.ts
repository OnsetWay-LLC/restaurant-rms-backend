import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import { StockMovementsService } from '../../inventory/stock-movements/stock-movements.service';
import { PurchaseEventsService } from '../common/document-events.service';
import { MONEY_DP } from '../common/purchasing.constants';

import { SupplierReturnsRepository } from './supplier-returns.repository';
import { SupplierReturnsService } from './supplier-returns.service';
import type { SupplierReturnView } from './supplier-returns.types';

const APP = 'app';

interface MovementIdRow {
  id: string;
}

interface CreditRow {
  invoice_id: string | null;
  amount: string;
}

/*
 * P2 — reverse a POSTED supplier return (linked or unlinked):
 *  - the stock goes back in (internal reversal of every issue movement; the
 *    inventory posting reverses its own entries),
 *  - the input-VAT entry of the return is reversed in the ledger,
 *  - the quantities returned on the receipt lines are released,
 *  - the credits applied to invoices are removed (credited_amount goes back),
 *  - the debit note created by the return is cancelled,
 *  - the return becomes `reversed` (its tax lines leave the input-tax ledger).
 */
@Injectable()
export class SupplierReturnsReverseService {
  constructor(
    private readonly repository: SupplierReturnsRepository,
    private readonly returns: SupplierReturnsService,
    private readonly stockMovements: StockMovementsService,
    private readonly journalEntries: JournalEntriesService,
    private readonly events: PurchaseEventsService,
  ) {}

  async reverse(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierReturnView> {
    const actorUserId = user.claims.sub;
    const head = await this.repository.findHeader(id);

    if (!head) {
      throw new NotFoundException({
        code: 'RETURN_NOT_FOUND',
        message: 'Return was not found.',
      });
    }

    assertBranchInScope(scope, head.branch_id);

    if (head.status !== 'posted') {
      throw new ConflictException({
        code: 'RETURN_NOT_POSTED',
        message: `The return is ${head.status}; only a posted return can be reversed.`,
        status: head.status,
      });
    }

    const text = reason.trim();

    /* the ledger entry first (own transaction): a locked period stops everything before any stock moves */
    if (head.tax_journal_entry_id) {
      await this.journalEntries.reverseEntry(
        head.tax_journal_entry_id,
        { reason: `Reversal of ${head.return_number}: ${text}` },
        user,
      );
    }

    await this.repository.transaction(async (trx) => {
      const header = await this.repository.findHeader(id, trx, true);

      if (!header || header.status !== 'posted') {
        throw new ConflictException({
          code: 'RETURN_NOT_POSTED',
          message: 'The return is no longer posted.',
        });
      }

      const lines = await this.repository.findLines(id, trx);

      for (const line of lines) {
        if (line.movement_group_id) {
          const movements = await trx<MovementIdRow>('inv_stock_movements')
            .withSchema(APP)
            .select('id')
            .where('movement_group_id', line.movement_group_id)
            .whereNull('reversed_movement_id')
            .orderBy('created_at', 'asc');

          for (const movement of movements) {
            await this.stockMovements.postInternalReversal(
              trx,
              movement.id,
              `Reversal of ${header.return_number}: ${text}`.slice(0, 500),
              actorUserId,
            );
          }
        }

        if (line.receipt_line_id) {
          await this.repository.addReturned(
            trx,
            line.receipt_line_id,
            new Decimal(line.qty).negated().toFixed(MONEY_DP),
          );
        }
      }

      const credits = await trx('pur_invoice_credits')
        .withSchema(APP)
        .select<CreditRow[]>('invoice_id', 'amount')
        .where({ return_id: id });

      for (const credit of credits) {
        if (credit.invoice_id) {
          await trx.raw(
            `UPDATE ${APP}.pur_invoices
                SET credited_amount = GREATEST(credited_amount - ?::numeric, 0)
              WHERE id = ?`,
            [credit.amount, credit.invoice_id],
          );
        }
      }

      await trx('pur_invoice_credits')
        .withSchema(APP)
        .where({ return_id: id })
        .delete();
      await trx('pur_debit_notes')
        .withSchema(APP)
        .where({ return_id: id, kind: 'return' })
        .whereNot({ status: 'cancelled' })
        .update({
          status: 'cancelled',
          cancelled_at: new Date(),
          cancelled_by: actorUserId,
          cancel_reason:
            `Return ${header.return_number} reversed: ${text}`.slice(0, 500),
          updated_at: new Date(),
        });
      await this.repository.updateHeader(trx, id, {
        status: 'reversed',
        reversed_at: new Date(),
        reversed_by: actorUserId,
        reverse_reason: text,
      });
      await this.events.log(trx, {
        type: 'return',
        id,
        event: 'reversed',
        from: 'posted',
        to: 'reversed',
        note: text,
        actorUserId,
      });
    });

    return this.returns.get(id, scope);
  }
}
