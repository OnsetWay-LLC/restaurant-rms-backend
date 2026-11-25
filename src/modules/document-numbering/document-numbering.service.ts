import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { DatabaseService } from '../../database/database.service';

import type {
  NumberingQueryDto,
  UpdateNumberingDto,
} from './document-numbering.dto';

const APP = 'app';

export interface NumberingSettingRow {
  doc_type: string;
  label_ar: string;
  label_en: string;
  prefix: string;
  digits: number;
  reset_frequency: 'yearly' | 'never';
  sort_order: number;
  wired: boolean;
  is_active: boolean;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface NumberingItem {
  doc_type: string;
  label_ar: string;
  label_en: string;
  prefix: string;
  digits: number;
  reset_frequency: 'yearly' | 'never';
  /* the year the figures below belong to (null for a type that never resets) */
  year: number | null;
  /* last number issued in that year (0 = none yet) */
  last_number: number;
  used: boolean;
  next_number: number;
  /* the number the next document would carry, e.g. IN-2026-000005 */
  next_preview: string;
  /* a module issues this document through DocumentNumberingService, so prefix / digits apply to it */
  wired: boolean;
  /* where the last number was read from */
  counter_sources: string[];
  /* the legacy counter has no year: last_number is its all-time value */
  legacy_not_yearly: boolean;
  updated_at: Date | null;
}

export interface NumberingEvent {
  id: string;
  doc_type: string;
  actor_user_id: string | null;
  change: Record<string, unknown>;
  created_at: Date;
}

/* counters the issuing modules already keep; read to never go below them, raised when next_number is set */
type LegacySource =
  | { kind: 'sal'; series: string; yearly: boolean }
  | { kind: 'inv'; docType: string }
  /* X1_REMAINING: journal entries (acc_journal_entries.entry_number, old format JE-000123) */
  | { kind: 'acc' };

const LEGACY: Record<string, LegacySource> = {
  sal_invoice: { kind: 'sal', series: 'INV', yearly: true },
  sal_credit_note: { kind: 'sal', series: 'CN', yearly: true },
  sal_quote: { kind: 'sal', series: 'QT', yearly: true },
  sal_order: { kind: 'sal', series: 'SO', yearly: true },
  sal_delivery_note: { kind: 'sal', series: 'DN', yearly: true },
  sal_contract: { kind: 'sal', series: 'CTR', yearly: false },
  sal_receipt: { kind: 'sal', series: 'VT:RECEIPT', yearly: true },
  inv_in: { kind: 'inv', docType: 'IN' },
  inv_out: { kind: 'inv', docType: 'OUT' },
  /* Z1_GLUE: purchasing keeps one counter per document in inv_document_sequences */
  pur_request: { kind: 'inv', docType: 'PUR_PR' },
  pur_order: { kind: 'inv', docType: 'PUR_PO' },
  pur_receipt: { kind: 'inv', docType: 'PUR_GRN' },
  pur_invoice: { kind: 'inv', docType: 'PUR_INV' },
  acc_journal: { kind: 'acc' },
};

type Db = Knex | Knex.Transaction;

interface LastRow {
  last: string;
}

function invalid(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): UnprocessableEntityException {
  return new UnprocessableEntityException({ code, message, ...extra });
}

export function formatNumber(
  setting: Pick<NumberingSettingRow, 'prefix' | 'digits' | 'reset_frequency'>,
  year: number | string,
  sequence: number,
): string {
  const padded = String(sequence).padStart(setting.digits, '0');

  return setting.reset_frequency === 'yearly'
    ? `${setting.prefix}-${String(year)}-${padded}`
    : `${setting.prefix}-${padded}`;
}

/*
 * R2_REPORT_COVERAGE: document numbering settings (prefix, digits, next
 * number per document type) and a gapless number generator other modules
 * call inside their own transaction.
 *
 * Counters: doc_numbering_counters (type, year). Some modules still keep
 * their own counters (sales documents, stock vouchers); those are read
 * here so the "last number" shown is the real one, and a number can never
 * be set below what was used. Setting next_number also raises those
 * counters, so the sales documents continue from it.
 */
@Injectable()
export class DocumentNumberingService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private currentYear(): number {
    return new Date().getFullYear();
  }

  private periodKey(
    setting: Pick<NumberingSettingRow, 'reset_frequency'>,
    year: number,
  ): string {
    return setting.reset_frequency === 'yearly' ? String(year) : '';
  }

  /* last number of the central counter and of the legacy counter */
  private async lastNumbers(
    db: Db,
    setting: NumberingSettingRow,
    year: number,
  ): Promise<{ central: number; legacy: number; legacyNotYearly: boolean }> {
    const period = this.periodKey(setting, year);
    const central = await db('doc_numbering_counters')
      .withSchema(APP)
      .where({ doc_type: setting.doc_type, period_key: period })
      .select<{ last_no: number }[]>('last_no')
      .first();
    const source = LEGACY[setting.doc_type];
    let legacy = 0;
    let legacyNotYearly = false;

    if (source?.kind === 'sal') {
      const result = await db.raw<{ rows: LastRow[] }>(
        `SELECT COALESCE(MAX(last_seq), 0)::text AS last
           FROM ${APP}.sal_number_sequences
          WHERE series_code = ? AND period_key = ?`,
        [source.series, source.yearly ? String(year) : ''],
      );

      legacy = Number(result.rows[0]?.last ?? 0);
    } else if (source?.kind === 'inv') {
      const result = await db.raw<{ rows: LastRow[] }>(
        `SELECT COALESCE(MAX(last_no), 0)::text AS last
           FROM ${APP}.inv_document_sequences
          WHERE doc_type = ?`,
        [source.docType],
      );

      legacy = Number(result.rows[0]?.last ?? 0);
      legacyNotYearly = true;
    } else if (source?.kind === 'acc') {
      /*
       * Only entries in the old "PREFIX-digits" shape count (a central number
       * like JE-2026-000001 has a second dash and belongs to the central
       * counter). A yearly type looks at the entries dated in that year.
       */
      const yearly = setting.reset_frequency === 'yearly';
      const result = yearly
        ? await db.raw<{ rows: LastRow[] }>(
            `SELECT COALESCE(MAX(substring(entry_number from '^[A-Za-z0-9]+-([0-9]+)$')::bigint), 0)::text AS last
               FROM ${APP}.acc_journal_entries
              WHERE EXTRACT(YEAR FROM entry_date)::integer = ?::integer`,
            [year],
          )
        : await db.raw<{ rows: LastRow[] }>(
            `SELECT COALESCE(MAX(substring(entry_number from '^[A-Za-z0-9]+-([0-9]+)$')::bigint), 0)::text AS last
               FROM ${APP}.acc_journal_entries`,
          );

      legacy = Number(result.rows[0]?.last ?? 0);
    }

    return { central: central?.last_no ?? 0, legacy, legacyNotYearly };
  }

  private async toItem(
    db: Db,
    setting: NumberingSettingRow,
    year: number,
  ): Promise<NumberingItem> {
    const { central, legacy, legacyNotYearly } = await this.lastNumbers(
      db,
      setting,
      year,
    );
    const last = Math.max(central, legacy);
    const yearly = setting.reset_frequency === 'yearly';
    const sources = ['central'];

    if (LEGACY[setting.doc_type])
      sources.push(legacy > 0 ? 'module_counter' : 'module_counter(empty)');

    return {
      doc_type: setting.doc_type,
      label_ar: setting.label_ar,
      label_en: setting.label_en,
      prefix: setting.prefix,
      digits: setting.digits,
      reset_frequency: setting.reset_frequency,
      year: yearly ? year : null,
      last_number: last,
      used: last > 0,
      next_number: last + 1,
      next_preview: formatNumber(setting, year, last + 1),
      wired: setting.wired,
      counter_sources: sources,
      legacy_not_yearly: legacyNotYearly,
      updated_at: setting.updated_at,
    };
  }

  private async load(db: Db, docType: string): Promise<NumberingSettingRow> {
    const row = await db('doc_numbering_settings')
      .withSchema(APP)
      .where({ doc_type: docType })
      .select<NumberingSettingRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'DOC_TYPE_NOT_FOUND',
        message: `There is no document type '${docType}'.`,
      });
    }

    return row;
  }

  async list(query: NumberingQueryDto): Promise<NumberingItem[]> {
    const year = query.year ?? this.currentYear();
    const rows = await this.db()('doc_numbering_settings')
      .withSchema(APP)
      .where({ is_active: true })
      .orderBy([
        { column: 'sort_order', order: 'asc' },
        { column: 'doc_type', order: 'asc' },
      ])
      .select<NumberingSettingRow[]>('*');
    const items: NumberingItem[] = [];
    const central = await this.centralOn();

    for (const row of rows) {
      const item = await this.toItem(this.db(), row, year);

      items.push({ ...item, wired: item.wired && central });
    }

    return items;
  }

  /* Z1_GLUE: the documents take the central numbers only while glue_settings.numbering_central is ON */
  private async centralOn(): Promise<boolean> {
    try {
      const row = await this.db()('glue_settings')
        .withSchema(APP)
        .where({ id: 1 })
        .select<{ numbering_central: boolean }[]>('numbering_central')
        .first();

      return row?.numbering_central ?? true;
    } catch {
      return true;
    }
  }

  async get(docType: string, query: NumberingQueryDto): Promise<NumberingItem> {
    const row = await this.load(this.db(), docType);
    const item = await this.toItem(
      this.db(),
      row,
      query.year ?? this.currentYear(),
    );

    return { ...item, wired: item.wired && (await this.centralOn()) };
  }

  async history(docType: string): Promise<NumberingEvent[]> {
    await this.load(this.db(), docType);

    return this.db()('doc_numbering_events')
      .withSchema(APP)
      .where({ doc_type: docType })
      .orderBy('created_at', 'desc')
      .limit(100)
      .select<NumberingEvent[]>('*');
  }

  /*
   * Change prefix / digits / next number. Never below a number already
   * used, never fewer digits than the largest number issued, prefix unique.
   */
  async update(
    docType: string,
    dto: UpdateNumberingDto,
    user: AuthenticatedUserContext,
    query: NumberingQueryDto = {},
  ): Promise<NumberingItem> {
    if (
      dto.prefix === undefined &&
      dto.digits === undefined &&
      dto.next_number === undefined
    ) {
      throw invalid('NOTHING_TO_CHANGE', 'Send prefix, digits or next_number.');
    }

    /*
     * ?year=YYYY scopes the change to that year's counter. The prefix and the
     * digit count belong to the document type (all years), so they cannot be
     * sent together with a year.
     */
    if (
      query.year !== undefined &&
      (dto.prefix !== undefined || dto.digits !== undefined)
    ) {
      throw invalid(
        'YEAR_SCOPE_NEXT_NUMBER_ONLY',
        'With ?year only next_number can be changed; prefix and digits apply to every year.',
      );
    }

    if (query.year !== undefined && dto.next_number === undefined) {
      throw invalid('NOTHING_TO_CHANGE', 'With ?year send next_number.');
    }

    const year = query.year ?? this.currentYear();

    return this.db().transaction(async (trx) => {
      const locked = await trx('doc_numbering_settings')
        .withSchema(APP)
        .where({ doc_type: docType })
        .forUpdate()
        .select<NumberingSettingRow[]>('*')
        .first();

      if (!locked) {
        throw new NotFoundException({
          code: 'DOC_TYPE_NOT_FOUND',
          message: `There is no document type '${docType}'.`,
        });
      }

      const before = { prefix: locked.prefix, digits: locked.digits };
      const prefix = dto.prefix ?? locked.prefix;
      const digits = dto.digits ?? locked.digits;
      const { central, legacy } = await this.lastNumbers(trx, locked, year);
      const lastUsed = Math.max(central, legacy);

      if (prefix !== locked.prefix) {
        const clash = await trx('doc_numbering_settings')
          .withSchema(APP)
          .where({ prefix })
          .whereNot({ doc_type: docType })
          .select<{ doc_type: string }[]>('doc_type')
          .first();

        if (clash) {
          throw new ConflictException({
            code: 'PREFIX_TAKEN',
            message: `The prefix '${prefix}' is already used by '${clash.doc_type}'.`,
            doc_type: clash.doc_type,
          });
        }
      }

      if (digits < locked.digits) {
        const all = await trx('doc_numbering_counters')
          .withSchema(APP)
          .where({ doc_type: docType })
          .max<{ max: number | null }[]>('last_no as max');
        const largest = Math.max(all[0]?.max ?? 0, legacy, lastUsed);

        if (String(largest).length > digits) {
          throw invalid(
            'DIGITS_TOO_SMALL',
            `A number with ${String(largest).length} digits was already issued, so the digit count cannot go below that.`,
            {
              largest_used: largest,
            },
          );
        }
      }

      const next = dto.next_number;

      if (next !== undefined) {
        if (next <= lastUsed) {
          throw invalid(
            'NEXT_NUMBER_BELOW_USED',
            `Number ${String(lastUsed)} was already issued; the next number must be at least ${String(lastUsed + 1)}.`,
            {
              last_used: lastUsed,
              minimum: lastUsed + 1,
            },
          );
        }
      }

      const effectiveNext = next ?? lastUsed + 1;

      if (String(effectiveNext).length > digits) {
        throw invalid(
          'NUMBER_TOO_LARGE_FOR_DIGITS',
          `Number ${String(effectiveNext)} does not fit in ${String(digits)} digits.`,
          { digits },
        );
      }

      await trx('doc_numbering_settings')
        .withSchema(APP)
        .where({ doc_type: docType })
        .update({
          prefix,
          digits,
          updated_at: new Date(),
          updated_by: user.claims.sub,
        });

      if (next !== undefined) {
        await this.raiseCounters(trx, locked, year, next - 1);
      }

      await trx('doc_numbering_events')
        .withSchema(APP)
        .insert({
          doc_type: docType,
          actor_user_id: user.claims.sub,
          change: JSON.stringify({
            before,
            after: { prefix, digits },
            next_number: next ?? null,
            year,
          }),
        });

      const fresh = await this.load(trx, docType);

      return this.toItem(trx, fresh, year);
    });
  }

  /* raises (never lowers) the central counter and the counters the module keeps */
  private async raiseCounters(
    trx: Knex.Transaction,
    setting: NumberingSettingRow,
    year: number,
    last: number,
  ): Promise<void> {
    const period = this.periodKey(setting, year);

    await trx.raw(
      `INSERT INTO ${APP}.doc_numbering_counters (doc_type, period_key, last_no)
       VALUES (?, ?, ?)
       ON CONFLICT (doc_type, period_key)
       DO UPDATE SET last_no = GREATEST(${APP}.doc_numbering_counters.last_no, EXCLUDED.last_no), updated_at = now()`,
      [setting.doc_type, period, last],
    );

    const source = LEGACY[setting.doc_type];

    if (source?.kind === 'sal') {
      const legacyPeriod = source.yearly ? String(year) : '';

      await trx.raw(
        `INSERT INTO ${APP}.sal_number_sequences (series_code, branch_key, period_key, last_seq)
         VALUES (?, 'ALL', ?, ?)
         ON CONFLICT (series_code, branch_key, period_key)
         DO UPDATE SET last_seq = GREATEST(${APP}.sal_number_sequences.last_seq, EXCLUDED.last_seq)`,
        [source.series, legacyPeriod, last],
      );
      await trx.raw(
        `UPDATE ${APP}.sal_number_sequences SET last_seq = GREATEST(last_seq, ?)
          WHERE series_code = ? AND period_key = ?`,
        [last, source.series, legacyPeriod],
      );
    } else if (source?.kind === 'inv') {
      await trx.raw(
        `INSERT INTO ${APP}.inv_document_sequences (doc_type, branch_key, last_no)
         VALUES (?, 'HQ', ?)
         ON CONFLICT (doc_type, branch_key)
         DO UPDATE SET last_no = GREATEST(${APP}.inv_document_sequences.last_no, EXCLUDED.last_no)`,
        [source.docType, last],
      );
      await trx.raw(
        `UPDATE ${APP}.inv_document_sequences SET last_no = GREATEST(last_no, ?) WHERE doc_type = ?`,
        [last, source.docType],
      );
    }
  }

  /*
   * For the modules that issue documents: the next gapless number, taken
   * inside the document's own transaction (a rolled-back document gives
   * its number back). `date` is the document date (YYYY-MM-DD); its year
   * picks the counter of a yearly type.
   */
  async next(
    trx: Knex.Transaction,
    docType: string,
    date: string,
  ): Promise<{ number: string; sequence: number }> {
    const setting = await this.load(trx, docType);
    const year = Number(date.slice(0, 4));
    const period = this.periodKey(setting, year);
    const { legacy } = await this.lastNumbers(trx, setting, year);
    const result = await trx.raw<{ rows: { last_no: number }[] }>(
      `INSERT INTO ${APP}.doc_numbering_counters (doc_type, period_key, last_no)
       VALUES (?, ?, ?)
       ON CONFLICT (doc_type, period_key)
       DO UPDATE SET last_no = GREATEST(${APP}.doc_numbering_counters.last_no, ?) + 1, updated_at = now()
       RETURNING last_no`,
      [docType, period, legacy + 1, legacy],
    );
    const sequence = Number(result.rows[0]?.last_no ?? legacy + 1);

    if (String(sequence).length > setting.digits) {
      throw invalid(
        'NUMBER_OVERFLOW',
        `The ${docType} counter reached ${String(sequence)}, which does not fit in ${String(setting.digits)} digits. Raise the digit count in the numbering settings.`,
      );
    }

    /* Z1_GLUE: keep the module's own counter at least as high, so switching the central numbering off never repeats a number */
    if (LEGACY[docType]) await this.raiseCounters(trx, setting, year, sequence);

    return { number: formatNumber(setting, year, sequence), sequence };
  }
}
