import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { GlueSettingsService } from '../../glue/glue-settings.service';
import { NumberingGlueService } from '../../glue/numbering-glue.service';

import type {
  CountRow,
  EntryNumberRow,
  IdRow,
  JournalEntry,
  JournalEntryListFilters,
  JournalLineView,
  PostingAccountRow,
  ValidatedLine,
} from './journal-entries.types';

const APP_SCHEMA = 'app';
const ENTRIES = 'acc_journal_entries';
const LINES = 'acc_journal_lines';

interface MaxNumberRow {
  max_no: number | null;
}

@Injectable()
export class JournalEntriesRepository {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly glueSettings: GlueSettingsService,
    private readonly numberingGlue: NumberingGlueService,
  ) {}

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.databaseService.getConnection().transaction(handler);
  }

  /*
   * JE-000001, JE-000002… — serialized with an advisory lock (no
   * sequence → no extra GRANT for the app DB user).
   */
  async nextEntryNumber(
    trx: Knex.Transaction,
    entryDate?: string | null,
  ): Promise<string> {
    /*
     * X1_REMAINING: with glue_settings.numbering_central AND journal_numbering_central
     * (default ON) the number comes from the central numbering settings
     * (acc_journal: prefix / digits / yearly reset); otherwise the old counter.
     */
    const settings = await this.glueSettings.get();

    if (settings.journal_numbering_central) {
      return this.numberingGlue.issue(
        trx,
        'acc_journal',
        entryDate ?? null,
        () => this.legacyEntryNumber(trx),
      );
    }

    return this.legacyEntryNumber(trx);
  }

  private async legacyEntryNumber(trx: Knex.Transaction): Promise<string> {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('acc_entry_number'))");

    /* only the old JE-000123 shape counts; central numbers (JE-2026-000123) are ignored here */
    const result = await trx.raw<{ rows: MaxNumberRow[] }>(`
      SELECT MAX(substring(entry_number from '^JE-([0-9]+)$')::integer) AS max_no
        FROM ${APP_SCHEMA}.${ENTRIES}
    `);

    const next = Number(result.rows[0]?.max_no ?? 0) + 1;

    return `JE-${String(next).padStart(6, '0')}`;
  }

  /* The book's opening-balances entry that is not reversed, if any. */
  async findActiveOpening(
    trx: Knex.Transaction,
    bookBranchId: string,
  ): Promise<{ id: string } | undefined> {
    return trx('acc_journal_entries')
      .withSchema(APP_SCHEMA)
      .select('id')
      .where({ book_branch_id: bookBranchId, entry_type: 'opening' })
      .whereNot('status', 'reversed')
      .first<{ id: string } | undefined>();
  }

  async insertEntry(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<JournalEntry> {
    const [row] = await trx(ENTRIES)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning<JournalEntry[]>('*');

    if (!row) {
      throw new Error('Failed to create journal entry.');
    }

    return row;
  }

  async updateEntry(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<JournalEntry> {
    const [row] = await trx(ENTRIES)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update(data)
      .returning<JournalEntry[]>('*');

    if (!row) {
      throw new Error('Failed to update journal entry.');
    }

    return row;
  }

  async deleteEntry(trx: Knex.Transaction, id: string): Promise<void> {
    await trx(ENTRIES).withSchema(APP_SCHEMA).where({ id }).delete();
  }

  async insertLines(
    trx: Knex.Transaction,
    entryId: string,
    lines: ValidatedLine[],
  ): Promise<void> {
    await trx(LINES)
      .withSchema(APP_SCHEMA)
      .insert(lines.map((line) => ({ ...line, entry_id: entryId })));
  }

  async deleteLines(trx: Knex.Transaction, entryId: string): Promise<void> {
    await trx(LINES)
      .withSchema(APP_SCHEMA)
      .where({ entry_id: entryId })
      .delete();
  }

  async baseCurrency(): Promise<string> {
    const row: unknown = await this.databaseService
      .getConnection()('restaurant_profile')
      .withSchema(APP_SCHEMA)
      .select('currency_code')
      .first();

    return (
      (row as { currency_code: string } | undefined)?.currency_code ?? 'JOD'
    ).toUpperCase();
  }

  findById(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<JournalEntry | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<JournalEntry>(ENTRIES)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  lockById(
    trx: Knex.Transaction,
    id: string,
  ): Promise<JournalEntry | undefined> {
    return trx<JournalEntry>(ENTRIES)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .forUpdate()
      .first();
  }

  findBySource(
    trx: Knex.Transaction,
    sourceModule: string,
    sourceEventId: string,
  ): Promise<JournalEntry | undefined> {
    return trx<JournalEntry>(ENTRIES)
      .withSchema(APP_SCHEMA)
      .where({ source_module: sourceModule, source_event_id: sourceEventId })
      .orderBy('entry_number', 'asc')
      .first();
  }

  /*
   * ACC-ENT — the entries of one operation across books.
   */
  findGroup(groupId: string, trx?: Knex.Transaction): Promise<JournalEntry[]> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<JournalEntry>(ENTRIES)
      .withSchema(APP_SCHEMA)
      .where({ posting_group_id: groupId })
      .orderBy('entry_number', 'asc');
  }

  async branchNames(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();

    const rows = await this.databaseService
      .getConnection()('branches')
      .withSchema(APP_SCHEMA)
      .select<{ id: string; name: string }[]>('id', 'name')
      .whereIn('id', ids);

    return new Map(rows.map((row) => [row.id, row.name]));
  }

  /* ids of the 1108 / 2105 (mother ↔ branch current) accounts among these */
  async findCurrentAccountIds(
    trx: Knex.Transaction,
    accountIds: string[],
  ): Promise<string[]> {
    if (accountIds.length === 0) {
      return [];
    }

    const rows = await trx(`${APP_SCHEMA}.acc_accounts`)
      .whereIn('id', accountIds)
      .andWhere((q) => {
        q.where('code', 'like', '1108%').orWhere('code', 'like', '2105%');
      })
      .select<{ id: string }[]>('id');

    return rows.map((row) => row.id);
  }

  findLines(
    entryId: string,
    trx?: Knex.Transaction,
  ): Promise<JournalLineView[]> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex(`${APP_SCHEMA}.${LINES} as l`)
      .join(`${APP_SCHEMA}.acc_accounts as a`, 'a.id', 'l.account_id')
      .leftJoin(`${APP_SCHEMA}.branches as b`, 'b.id', 'l.branch_id')
      .select<JournalLineView[]>(
        'l.*',
        'a.code as account_code',
        'a.name as account_name',
        'b.name as branch_name',
      )
      .where('l.entry_id', entryId)
      .orderBy('l.line_no', 'asc');
  }

  findEntryNumbers(ids: string[]): Promise<EntryNumberRow[]> {
    return this.databaseService
      .getConnection()<JournalEntry>(ENTRIES)
      .withSchema(APP_SCHEMA)
      .select<EntryNumberRow[]>('id', 'entry_number')
      .whereIn('id', ids);
  }

  findAccounts(
    trx: Knex.Transaction,
    ids: string[],
  ): Promise<PostingAccountRow[]> {
    return trx('acc_accounts')
      .withSchema(APP_SCHEMA)
      .select<PostingAccountRow[]>(
        'id',
        'code',
        'book_branch_id',
        'is_active',
        'is_postable',
      )
      .whereIn('id', ids);
  }

  findBranchIds(trx: Knex.Transaction, ids: string[]): Promise<IdRow[]> {
    return trx('branches')
      .withSchema(APP_SCHEMA)
      .select<IdRow[]>('id')
      .whereIn('id', ids);
  }

  async findMany(filters: JournalEntryListFilters): Promise<JournalEntry[]> {
    const query = this.databaseService
      .getConnection()(ENTRIES)
      .withSchema(APP_SCHEMA)
      .select('*');

    this.applyFilters(query, filters);

    return (await query
      .orderBy('entry_date', 'desc')
      .orderBy('entry_number', 'desc')
      .limit(filters.limit)
      .offset(filters.offset)) as JournalEntry[];
  }

  async count(filters: JournalEntryListFilters): Promise<number> {
    const query = this.databaseService
      .getConnection()(ENTRIES)
      .withSchema(APP_SCHEMA);

    this.applyFilters(query, filters);

    const rows = await query.count<CountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  private applyFilters(
    query: Knex.QueryBuilder,
    filters: JournalEntryListFilters,
  ): void {
    if (filters.book_branch_ids) {
      query.whereIn('book_branch_id', filters.book_branch_ids);
    }

    if (filters.book_branch_id) {
      query.where('book_branch_id', filters.book_branch_id);
    }

    if (filters.status) {
      query.where('status', filters.status);
    }

    if (filters.has_fx !== undefined) {
      query.where('has_fx', filters.has_fx);
    }

    if (filters.fx_stale !== undefined) {
      query.where('fx_is_stale', filters.fx_stale);
    }

    if (filters.entry_type) {
      query.where('entry_type', filters.entry_type);
    }

    if (filters.from) {
      query.where('entry_date', '>=', filters.from);
    }

    if (filters.to) {
      query.where('entry_date', '<=', filters.to);
    }

    if (filters.search) {
      const pattern = `%${filters.search.replace(/[\\%_]/g, '\\$&')}%`;

      query.where((builder) => {
        builder
          .whereRaw('entry_number ILIKE ?', [pattern])
          .orWhereRaw('description ILIKE ?', [pattern]);
      });
    }

    if (filters.account_id || filters.branch_id) {
      query.whereExists((sub) => {
        sub
          .select('fl.id')
          .from(`${APP_SCHEMA}.${LINES} as fl`)
          .whereRaw(`fl.entry_id = ${APP_SCHEMA}.${ENTRIES}.id`);

        if (filters.account_id) {
          sub.where('fl.account_id', filters.account_id);
        }

        if (filters.branch_id) {
          sub.where('fl.branch_id', filters.branch_id);
        }
      });
    }
  }
}
