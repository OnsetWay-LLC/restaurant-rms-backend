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
import { SupplierAccountsService } from '../../accounting/inventory-posting/supplier-accounts.service';
import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import { PurchaseEventsService } from '../common/document-events.service';
import { PurchaseNumbersService } from '../common/document-numbers.service';
import { PurchaseTaxService } from '../common/purchase-tax.service';
import { MONEY_DP, PUR_SOURCE_MODULE } from '../common/purchasing.constants';
import { SupplierReturnsRepository } from '../returns/supplier-returns.repository';

import type {
  CancelDebitNoteDto,
  CreateDebitNoteDto,
  ListDebitNotesQueryDto,
  UpdateDebitNoteDto,
} from './dto/debit-note.dto';

const APP = 'app';
const fmt = (value: Decimal): string => value.toFixed(MONEY_DP);

export interface DebitNoteRow {
  id: string;
  debit_note_number: string;
  supplier_id: string;
  branch_id: string;
  return_id: string | null;
  invoice_id: string | null;
  kind: 'return' | 'manual';
  status: 'draft' | 'posted' | 'cancelled';
  note_date: string;
  reason: string;
  subtotal: string;
  tax_total: string;
  total: string;
  tax_group_code: string | null;
  tax_rate: string;
  counter_account_id: string | null;
  journal_entry_id: string | null;
  posted_at: Date | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  created_at: Date;
}

/*
 * FR-PUR-012 — supplier debit notes.
 *  - kind 'return': created automatically (already posted) when a return
 *    is posted — it is the document the supplier receives; the ledger is
 *    carried by the return itself, so it has no entry of its own.
 *  - kind 'manual': draft → posted (Dr supplier payable / Cr counter
 *    account + Cr input VAT) → cancelled (posted ones are reversed).
 */
@Injectable()
export class DebitNotesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly numbers: PurchaseNumbersService,
    private readonly events: PurchaseEventsService,
    private readonly tax: PurchaseTaxService,
    private readonly postingService: PostingService,
    private readonly mappings: MappingsService,
    private readonly supplierAccounts: SupplierAccountsService,
    private readonly journalEntries: JournalEntriesService,
    private readonly returnsRepository: SupplierReturnsRepository,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ reads --------------------------- */

  async list(query: ListDebitNotesQueryDto, scope: DataScope) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const build = () => {
      const q = this.db()('pur_debit_notes as d')
        .withSchema(APP)
        .leftJoin('pur_suppliers as s', 's.id', 'd.supplier_id')
        .leftJoin('pur_returns as r', 'r.id', 'd.return_id');

      if (query.supplier_id) q.where('d.supplier_id', query.supplier_id);
      if (query.status) q.where('d.status', query.status);
      if (query.kind) q.where('d.kind', query.kind);
      if (query.from) q.where('d.note_date', '>=', query.from);
      if (query.to) q.where('d.note_date', '<=', query.to);
      this.applyScope(q, scope);

      return q;
    };

    const [items, count] = await Promise.all([
      build()
        .select(
          'd.id',
          'd.debit_note_number',
          'd.kind',
          'd.status',
          'd.supplier_id',
          's.name as supplier_name',
          'd.branch_id',
          'd.return_id',
          'r.return_number',
          'd.invoice_id',
          this.db().raw('d.note_date::text as note_date'),
          'd.reason',
          'd.subtotal',
          'd.tax_total',
          'd.total',
        )
        .orderBy('d.created_at', 'desc')
        .limit(limit)
        .offset((page - 1) * limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return { items, total: Number(count?.count ?? 0), page, limit };
  }

  async get(id: string, scope: DataScope) {
    const row = await this.requireRow(id);

    assertBranchInScope(scope, row.branch_id);

    const events = await this.db()('pur_document_events')
      .withSchema(APP)
      .where({ document_type: 'debit_note', document_id: id })
      .orderBy('created_at', 'asc');

    return { ...row, events };
  }

  /* ------------------------------ manual -------------------------- */

  async create(
    dto: CreateDebitNoteDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);

    const id = await this.db().transaction(async (trx) => {
      await this.assertSupplier(trx, dto.supplier_id);

      if (dto.invoice_id) {
        await this.assertInvoice(trx, dto.invoice_id, dto.supplier_id);
      }

      const amounts = await this.amounts(
        trx,
        dto.subtotal,
        dto.tax_group_code,
        dto.branch_id,
        dto.note_date,
      );
      const number = await this.numbers.next(trx, 'debit_note');
      const [row] = await trx('pur_debit_notes')
        .withSchema(APP)
        .insert({
          debit_note_number: number,
          supplier_id: dto.supplier_id,
          branch_id: dto.branch_id,
          invoice_id: dto.invoice_id ?? null,
          kind: 'manual',
          status: 'draft',
          note_date: dto.note_date,
          reason: dto.reason.trim(),
          counter_account_id: dto.counter_account_id,
          ...amounts,
          created_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');

      await this.events.log(trx, {
        type: 'debit_note',
        id: row.id,
        event: 'created',
        to: 'draft',
        actorUserId: user.claims.sub,
      });

      return row.id;
    });

    return this.get(id, scope);
  }

  async update(
    id: string,
    dto: UpdateDebitNoteDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    await this.db().transaction(async (trx) => {
      const row = await this.lock(trx, id, scope, ['draft'], 'manual');
      const data: Record<string, unknown> = {
        updated_at: new Date(),
        updated_by: user.claims.sub,
      };

      if (dto.invoice_id !== undefined) {
        if (dto.invoice_id) {
          await this.assertInvoice(trx, dto.invoice_id, row.supplier_id);
        }
        data.invoice_id = dto.invoice_id;
      }

      if (dto.reason !== undefined) data.reason = dto.reason.trim();
      if (dto.counter_account_id)
        data.counter_account_id = dto.counter_account_id;

      const date = dto.note_date ?? String(row.note_date).slice(0, 10);

      if (dto.note_date) data.note_date = dto.note_date;

      if (
        dto.subtotal !== undefined ||
        dto.tax_group_code !== undefined ||
        dto.note_date !== undefined
      ) {
        Object.assign(
          data,
          await this.amounts(
            trx,
            dto.subtotal ?? Number(row.subtotal),
            dto.tax_group_code ?? (row.tax_group_code as string),
            row.branch_id,
            date,
          ),
        );
      }

      await trx('pur_debit_notes').withSchema(APP).where({ id }).update(data);
      await this.events.log(trx, {
        type: 'debit_note',
        id,
        event: 'updated',
        actorUserId: user.claims.sub,
      });
    });

    return this.get(id, scope);
  }

  async post(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    const actorUserId = user.claims.sub;

    await this.db().transaction(async (trx) => {
      const row = await this.lock(trx, id, scope, ['draft'], 'manual');
      const supplier = await this.returnsRepository.findSupplier(
        row.supplier_id,
        trx,
      );

      if (!supplier || !row.counter_account_id) {
        throw new UnprocessableEntityException({
          code: 'DEBIT_NOTE_INCOMPLETE',
          message: 'The debit note needs a supplier and a counter account.',
        });
      }

      const bookId = row.branch_id;
      const payableId = await this.supplierAccounts.requireSupplierAccount(
        trx,
        supplier,
        bookId,
        actorUserId,
      );
      const description = `${row.debit_note_number} — ${row.reason}`.slice(
        0,
        300,
      );
      const lines = [
        {
          account_id: payableId,
          branch_id: bookId,
          debit: row.total,
          description,
        },
        {
          account_id: row.counter_account_id,
          branch_id: bookId,
          credit: row.subtotal,
          description,
        },
      ];

      if (new Decimal(row.tax_total).gt(0)) {
        lines.push({
          account_id: await this.mappings.resolveAccountId(
            'input_vat',
            bookId,
            trx,
          ),
          branch_id: bookId,
          credit: row.tax_total,
          description,
        });
      }

      const entry = await this.postingService.postEntry(
        trx,
        {
          entry_date: String(row.note_date).slice(0, 10),
          entry_type: 'purchase',
          description,
          source_module: PUR_SOURCE_MODULE,
          source_event_id: id,
          amounts_in: 'branch_currency',
          lines,
        },
        actorUserId,
      );

      await this.applyToInvoice(trx, row, actorUserId);
      await trx('pur_debit_notes').withSchema(APP).where({ id }).update({
        status: 'posted',
        journal_entry_id: entry.id,
        posted_at: new Date(),
        posted_by: actorUserId,
        updated_at: new Date(),
      });
      await this.events.log(trx, {
        type: 'debit_note',
        id,
        event: 'posted',
        from: 'draft',
        to: 'posted',
        actorUserId,
      });
    });

    return this.get(id, scope);
  }

  async cancel(
    id: string,
    dto: CancelDebitNoteDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const actorUserId = user.claims.sub;
    const before = await this.requireRow(id);

    assertBranchInScope(scope, before.branch_id);

    if (before.kind === 'return') {
      throw new ConflictException({
        code: 'DEBIT_NOTE_OF_RETURN',
        message:
          'This debit note belongs to a posted return and cannot be cancelled.',
      });
    }

    if (before.status === 'cancelled') {
      throw new ConflictException({
        code: 'DEBIT_NOTE_CANCELLED',
        message: 'The debit note is already cancelled.',
      });
    }

    /* a posted note is reversed in the ledger first (own transaction) */
    if (before.status === 'posted' && before.journal_entry_id) {
      await this.journalEntries.reverseEntry(
        before.journal_entry_id,
        {
          reason: `Reversal of ${before.debit_note_number}: ${dto.reason.trim()}`,
        },
        user,
      );
    }

    await this.db().transaction(async (trx) => {
      const row = await this.lock(
        trx,
        id,
        scope,
        ['draft', 'posted'],
        'manual',
      );

      if (row.status === 'posted') {
        const credits = await trx('pur_invoice_credits')
          .withSchema(APP)
          .where({ debit_note_id: id });

        for (const credit of credits as {
          invoice_id: string | null;
          amount: string;
        }[]) {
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
          .where({ debit_note_id: id })
          .delete();
      }

      await trx('pur_debit_notes').withSchema(APP).where({ id }).update({
        status: 'cancelled',
        cancelled_at: new Date(),
        cancelled_by: actorUserId,
        cancel_reason: dto.reason.trim(),
        updated_at: new Date(),
      });
      await this.events.log(trx, {
        type: 'debit_note',
        id,
        event: 'cancelled',
        from: row.status,
        to: 'cancelled',
        note: dto.reason,
        actorUserId,
      });
    });

    return this.get(id, scope);
  }

  /* ------------------------------ from a return ------------------- */

  /*
   * Called by the return posting, inside its transaction: the document
   * the supplier receives for the goods that went back.
   */
  async createForPostedReturn(
    trx: Knex.Transaction,
    header: {
      id: string;
      supplier_id: string;
      branch_id: string;
      invoice_id: string | null;
      return_date: string;
      reason: string;
      subtotal: string;
      tax_total: string;
      total: string;
    },
    actorUserId: string,
  ): Promise<string> {
    const number = await this.numbers.next(trx, 'debit_note');
    const [row] = await trx('pur_debit_notes')
      .withSchema(APP)
      .insert({
        debit_note_number: number,
        supplier_id: header.supplier_id,
        branch_id: header.branch_id,
        return_id: header.id,
        invoice_id: header.invoice_id,
        kind: 'return',
        status: 'posted',
        note_date: header.return_date,
        reason: header.reason,
        subtotal: header.subtotal,
        tax_total: header.tax_total,
        total: header.total,
        posted_at: new Date(),
        posted_by: actorUserId,
        created_by: actorUserId,
      })
      .returning<{ id: string }[]>('id');

    await this.events.log(trx, {
      type: 'debit_note',
      id: row.id,
      event: 'created_from_return',
      to: 'posted',
      actorUserId,
    });

    return row.id;
  }

  /* ------------------------------ helpers ------------------------- */

  private async applyToInvoice(
    trx: Knex.Transaction,
    row: DebitNoteRow,
    actorUserId: string,
  ): Promise<void> {
    let remaining = new Decimal(row.total);

    if (row.invoice_id) {
      const invoice = (await trx('pur_invoices')
        .withSchema(APP)
        .where({ id: row.invoice_id, status: 'posted' })
        .forUpdate()
        .first()) as
        | {
            id: string;
            total: string;
            paid_amount: string;
            credited_amount: string;
          }
        | undefined;

      if (invoice) {
        const open = new Decimal(invoice.total)
          .minus(invoice.paid_amount)
          .minus(invoice.credited_amount);
        const take = Decimal.min(open, remaining);

        if (take.gt(0)) {
          await this.returnsRepository.addInvoiceCredit(trx, {
            supplier_id: row.supplier_id,
            invoice_id: invoice.id,
            return_id: null,
            debit_note_id: row.id,
            amount: fmt(take),
            created_by: actorUserId,
          });
          remaining = remaining.minus(take);
        }
      }
    }

    if (remaining.gt(0)) {
      await this.returnsRepository.addInvoiceCredit(trx, {
        supplier_id: row.supplier_id,
        invoice_id: null,
        return_id: null,
        debit_note_id: row.id,
        amount: fmt(remaining),
        created_by: actorUserId,
      });
    }
  }

  private async amounts(
    db: Knex | Knex.Transaction,
    subtotal: number,
    taxGroupCode: string,
    branchId: string,
    date: string,
  ) {
    const code = taxGroupCode.trim().toUpperCase();

    this.tax.requireCodes([code]);

    const rates = await this.tax.ratesFor([code], branchId, date);
    const rate = rates.get(code) ?? new Decimal(0);
    const line = this.tax.line(1, new Decimal(subtotal), rate);

    void db;

    return {
      subtotal: fmt(line.net),
      tax_total: fmt(line.tax),
      total: fmt(line.total),
      tax_group_code: code,
      tax_rate: rate.toFixed(MONEY_DP),
    };
  }

  private async lock(
    trx: Knex.Transaction,
    id: string,
    scope: DataScope,
    statuses: string[],
    kind: 'manual' | 'return',
  ): Promise<DebitNoteRow> {
    const row = (await trx('pur_debit_notes')
      .withSchema(APP)
      .select('*', trx.raw('note_date::text as note_date'))
      .where({ id })
      .forUpdate()
      .first()) as DebitNoteRow | undefined;

    if (!row) {
      throw new NotFoundException({
        code: 'DEBIT_NOTE_NOT_FOUND',
        message: 'Debit note was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    if (row.kind !== kind || !statuses.includes(row.status)) {
      throw new ConflictException({
        code: 'DEBIT_NOTE_STATE',
        message: `The debit note is ${row.status} (${row.kind}); this action needs ${statuses.join(' / ')} ${kind}.`,
        status: row.status,
      });
    }

    return row;
  }

  private async requireRow(id: string): Promise<DebitNoteRow> {
    const row = (await this.db()('pur_debit_notes')
      .withSchema(APP)
      .select('*', this.db().raw('note_date::text as note_date'))
      .where({ id })
      .first()) as DebitNoteRow | undefined;

    if (!row) {
      throw new NotFoundException({
        code: 'DEBIT_NOTE_NOT_FOUND',
        message: 'Debit note was not found.',
      });
    }

    return row;
  }

  private async assertSupplier(db: Knex | Knex.Transaction, id: string) {
    const row = await db('pur_suppliers')
      .withSchema(APP)
      .select('id')
      .where({ id })
      .first<{ id: string } | undefined>();

    if (!row) {
      throw new NotFoundException({
        code: 'SUPPLIER_NOT_FOUND',
        message: 'Supplier was not found.',
      });
    }
  }

  private async assertInvoice(
    db: Knex | Knex.Transaction,
    invoiceId: string,
    supplierId: string,
  ) {
    const row = await db('pur_invoices')
      .withSchema(APP)
      .select('id')
      .where({ id: invoiceId, supplier_id: supplierId })
      .first<{ id: string } | undefined>();

    if (!row) {
      throw new UnprocessableEntityException({
        code: 'INVOICE_SUPPLIER_MISMATCH',
        message: 'The invoice does not exist or belongs to another supplier.',
      });
    }
  }

  private applyScope(query: Knex.QueryBuilder, scope: DataScope): void {
    applyBranchScope(query, 'd.branch_id', scope);
  }
}
