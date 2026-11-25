import { createHash } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type {
  Paginated,
  StatementImportRow,
  StatementLineRow,
} from '../banking.types';
import { APP, BankingSupportService } from '../common/bnk-support.service';
import type {
  ImportStatementDto,
  ListImportsQueryDto,
  ListLinesQueryDto,
} from '../dto/banking.dto';

import { detectAnyFormat, parseAnyStatement } from './statement-formats';
import { StatementParseError } from './statement-parsers';

const VIEW = 'bnk.statement_import.view';
const CREATE = 'bnk.statement_import.create';
const CHUNK = 500;

export interface UploadedStatementFile {
  originalname: string;
  buffer: Buffer;
  size: number;
}

export interface StatementImportResult extends StatementImportRow {
  lines_preview: StatementLineRow[];
}

/*
 * FR-BNK-005 - statement import (CSV + simple MT940). The same bank
 * account cannot import an overlapping date range twice (BR-BNK-12);
 * nothing is deleted (BR-BNK-04): an import is voided, not removed.
 */
@Injectable()
export class StatementsService {
  constructor(private readonly support: BankingSupportService) {}

  async import(
    file: UploadedStatementFile | undefined,
    dto: ImportStatementDto,
    user: AuthenticatedUserContext,
  ): Promise<StatementImportResult> {
    if (!file || file.size === 0) {
      throw new BadRequestException({
        code: 'BNK_STATEMENT_FILE_REQUIRED',
        message: 'Upload the statement file in the "file" field.',
      });
    }

    const db = this.support.db();
    const bank = await this.support.findBank(db, dto.bank_account_id);

    await this.support.assertWrite(user, CREATE, bank.branch_id);
    this.support.assertBankActive(bank);

    const content = file.buffer.toString('utf8');
    const format =
      dto.file_format ?? detectAnyFormat(file.originalname, content);
    let parsed: ReturnType<typeof parseAnyStatement>;

    try {
      parsed = parseAnyStatement(format, content);
    } catch (error) {
      if (error instanceof StatementParseError) {
        throw new BadRequestException({
          code: 'BNK_STATEMENT_INVALID',
          message: error.message,
          file_format: format,
        });
      }

      throw error;
    }

    if (
      parsed.currency &&
      parsed.currency.toUpperCase() !== bank.currency_code.toUpperCase()
    ) {
      throw new BadRequestException({
        code: 'BNK_CURRENCY_MISMATCH',
        message: `The statement currency ${parsed.currency} differs from the bank account currency ${bank.currency_code}.`,
      });
    }

    const dates = parsed.lines.map((line) => line.txn_date).sort();
    const periodStart = dates[0];
    const periodEnd = dates[dates.length - 1];
    const hash = createHash('sha256').update(content).digest('hex');
    const importId = await db.transaction(async (trx) => {
      /* serialise imports of one bank account */
      await this.support.findBank(trx, bank.id, { forUpdate: true });

      const previous = await trx('bnk_statement_imports')
        .withSchema(APP)
        .where({ bank_account_id: bank.id })
        .whereNull('voided_at')
        .andWhere((builder) => {
          void builder.where('file_hash', hash).orWhere((range) => {
            void range
              .where('period_start', '<=', periodEnd)
              .andWhere('period_end', '>=', periodStart);
          });
        })
        .select<{ id: string; period_start: string; period_end: string }[]>(
          'id',
          'period_start',
          'period_end',
        )
        .first();

      if (previous) {
        throw new ConflictException({
          code: 'BNK_STATEMENT_DUPLICATE',
          message: `A statement for ${previous.period_start} to ${previous.period_end} was already imported for this bank account.`,
          previous_import_id: previous.id,
        });
      }

      const [created] = await trx('bnk_statement_imports')
        .withSchema(APP)
        .insert({
          bank_account_id: bank.id,
          file_name: file.originalname.slice(0, 255),
          file_format: parsed.format,
          file_hash: hash,
          period_start: periodStart,
          period_end: periodEnd,
          opening_balance: parsed.opening_balance,
          closing_balance: parsed.closing_balance,
          line_count: parsed.lines.length,
          status:
            parsed.warnings.length > 0
              ? 'completed_with_warnings'
              : 'completed',
          warnings: JSON.stringify(parsed.warnings),
          imported_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');

      for (let i = 0; i < parsed.lines.length; i += CHUNK) {
        await trx('bnk_statement_lines')
          .withSchema(APP)
          .insert(
            parsed.lines.slice(i, i + CHUNK).map((line) => ({
              import_id: created.id,
              bank_account_id: bank.id,
              line_no: line.line_no,
              txn_date: line.txn_date,
              value_date: line.value_date,
              description: line.description,
              reference: line.reference,
              amount: line.amount,
              running_balance: line.running_balance,
            })),
          );
      }

      await this.support.event(
        trx,
        'bnk_statement_import',
        created.id,
        'statement_import.uploaded',
        user.claims.sub,
        {
          file_name: file.originalname,
          lines: parsed.lines.length,
          format: parsed.format,
        },
      );

      return created.id;
    });

    const row = await this.requireImport(db, importId);

    return {
      ...row,
      lines_preview: await this.lines(importId, { page: 1, limit: 20 }, user),
    };
  }

  async list(
    query: ListImportsQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<Paginated<StatementImportRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const readable = await this.support.readableBooks(user, VIEW);
    const base = this.support
      .db()('bnk_statement_imports as i')
      .withSchema(APP)
      .join('bnk_bank_accounts as b', 'b.id', 'i.bank_account_id')
      .whereIn('b.branch_id', readable);

    if (query.bank_account_id)
      base.andWhere('i.bank_account_id', query.bank_account_id);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('i.id as count');
    const items = await base
      .clone()
      .select<StatementImportRow[]>('i.*')
      .orderBy('i.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  async get(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<StatementImportRow> {
    const row = await this.requireImport(this.support.db(), id);
    const bank = await this.support.findBank(
      this.support.db(),
      row.bank_account_id,
    );

    await this.support.assertRead(user, VIEW, bank.branch_id);

    return row;
  }

  /*
   * GET .../statement-imports/:id/lines - returns a plain array of lines
   * (the controller wraps the paging).
   */
  async lines(
    importId: string,
    query: ListLinesQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<StatementLineRow[]> {
    const row = await this.get(importId, user);
    const page = query.page ?? 1;
    const limit = query.limit ?? 100;
    const q = this.support
      .db()('bnk_statement_lines')
      .withSchema(APP)
      .where({ import_id: row.id });

    if (query.match_status) q.andWhere({ match_status: query.match_status });

    return q
      .select<StatementLineRow[]>('*')
      .orderBy('line_no')
      .limit(limit)
      .offset((page - 1) * limit);
  }

  /* BR-BNK-04: an import is voided (its lines leave every calculation) */
  async voidImport(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<StatementImportRow> {
    const db = this.support.db();

    await db.transaction(async (trx) => {
      const row = await this.requireImport(trx, id);
      const bank = await this.support.findBank(trx, row.bank_account_id);

      await this.support.assertWrite(user, CREATE, bank.branch_id);

      if (row.voided_at) return;

      this.support.assertNotReconciled(bank, row.period_start);

      const used = await trx('bnk_statement_lines as l')
        .withSchema(APP)
        .where('l.import_id', id)
        .where((builder) => {
          void builder
            .whereNot('l.match_status', 'unmatched')
            .orWhereExists(
              trx('bnk_unmatched_items as u')
                .withSchema(APP)
                .whereRaw('u.statement_line_id = l.id')
                .select(trx.raw('1')),
            );
        })
        .count<{ count: string }[]>('l.id as count');

      if (Number(used[0].count) > 0) {
        throw new ConflictException({
          code: 'BNK_STATEMENT_IN_USE',
          message:
            'Some lines of this statement are matched or classified. Unmatch them first.',
        });
      }

      await trx('bnk_statement_imports')
        .withSchema(APP)
        .where({ id })
        .update({ voided_at: trx.fn.now(), voided_by: user.claims.sub });
      await this.support.event(
        trx,
        'bnk_statement_import',
        id,
        'statement_import.voided',
        user.claims.sub,
      );
    });

    return this.requireImport(db, id);
  }

  private async requireImport(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<StatementImportRow> {
    const row = await db('bnk_statement_imports')
      .withSchema(APP)
      .where({ id })
      .select<StatementImportRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BNK_IMPORT_NOT_FOUND',
        message: 'Statement import was not found.',
      });
    }

    return row;
  }
}
