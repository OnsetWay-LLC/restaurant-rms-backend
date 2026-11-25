import { createHash } from 'node:crypto';

import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { first, many, S } from '../delivery.db';

import type {
  ColumnMapDto,
  CreateTemplateDto,
  ImportStatementDto,
  ListStatementsQueryDto,
  ManualStatementDto,
  StatementLinesQueryDto,
} from './dto/ops.dto';
import { applyScope, d, fail, loadSettings, m4, pageOf } from './ops.common';
import type { Page, Trx } from './ops.common';

export interface ParsedLine {
  line_type: string;
  external_order_id: string | null;
  line_date: string | null;
  gross_amount: Decimal;
  commission_amount: Decimal;
  commission_tax: Decimal;
  promo_amount: Decimal;
  fee_amount: Decimal;
  net_amount: Decimal;
  raw: Record<string, string> | null;
}

const TYPES = ['order', 'adjustment', 'refund', 'fee', 'bonus', 'payout'];

/* RFC-4180 style CSV (quotes, doubled quotes, embedded newlines) */
export function parseCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];

    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (c === '"') {
        quoted = false;
      } else {
        cell += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === delimiter) {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell);
      cell = '';
      if (row.some((x) => x.trim() !== '')) rows.push(row);
      row = [];
    } else {
      cell += c;
    }
  }

  row.push(cell);
  if (row.some((x) => x.trim() !== '')) rows.push(row);

  return rows;
}

function money(
  value: string | undefined,
  field: string,
  lineNo: number,
): Decimal {
  const cleaned = (value ?? '').replace(/[,\s]/g, '');

  if (cleaned === '') return d(0);

  try {
    return new Decimal(cleaned);
  } catch {
    return fail(
      'DLV_STATEMENT_BAD_VALUE',
      `Line ${lineNo}: ${field} is not a number.`,
      { line_no: lineNo, field },
    );
  }
}

@Injectable()
export class DlvStatementsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ templates ----------------------------- */

  async createTemplate(dto: CreateTemplateDto, user: AuthenticatedUserContext) {
    return this.db.transaction(async (trx) => {
      if (dto.is_default) {
        await trx('dlv_statement_templates')
          .withSchema(S)
          .where({ provider_id: dto.provider_id })
          .update({ is_default: false });
      }

      const [row] = await trx('dlv_statement_templates')
        .withSchema(S)
        .insert({
          provider_id: dto.provider_id,
          name: dto.name,
          delimiter: dto.delimiter ?? ',',
          column_map: JSON.stringify(dto.column_map),
          is_default: dto.is_default ?? false,
          created_by: user.claims.sub,
        })
        .onConflict(['provider_id', 'name'])
        .merge()
        .returning<Record<string, unknown>[]>('*');

      return row;
    });
  }

  templates(providerId: string) {
    return many<Record<string, unknown>>(
      this.db
        .from(`${S}.dlv_statement_templates`)
        .select('*')
        .where({ provider_id: providerId })
        .orderBy('name'),
    );
  }

  /* ------------------------------ import ----------------------------- */

  async importCsv(
    dto: ImportStatementDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);

    let map: ColumnMapDto | undefined = dto.column_map;
    let delimiter = dto.delimiter ?? ',';

    if (dto.template_id) {
      const tpl = await first<{ column_map: ColumnMapDto; delimiter: string }>(
        this.db
          .from(`${S}.dlv_statement_templates`)
          .select('column_map', 'delimiter')
          .where({ id: dto.template_id, provider_id: dto.provider_id }),
      );

      if (!tpl) {
        throw new NotFoundException({
          code: 'DLV_TEMPLATE_NOT_FOUND',
          message: 'Template was not found.',
        });
      }

      map = tpl.column_map;
      delimiter = dto.delimiter ?? tpl.delimiter;
    }

    if (!map) {
      const def = await first<{ column_map: ColumnMapDto; delimiter: string }>(
        this.db
          .from(`${S}.dlv_statement_templates`)
          .select('column_map', 'delimiter')
          .where({ provider_id: dto.provider_id, is_default: true }),
      );

      if (!def)
        fail('DLV_TEMPLATE_REQUIRED', 'Send template_id or column_map.');

      map = (def as { column_map: ColumnMapDto }).column_map;
      delimiter = dto.delimiter ?? (def as { delimiter: string }).delimiter;
    }

    const rows = parseCsv(dto.csv_text, delimiter === '\\t' ? '\t' : delimiter);

    if (rows.length < 2)
      fail('DLV_STATEMENT_EMPTY', 'The file has no data rows.');

    const header = rows[0].map((h) => h.trim());
    const colOf = (name: string | undefined): number => {
      if (!name) return -1;

      const index = header.findIndex(
        (h) => h.toLowerCase() === name.trim().toLowerCase(),
      );

      if (index < 0)
        fail(
          'DLV_STATEMENT_COLUMN_MISSING',
          `Column "${name}" was not found in the file.`,
          { column: name },
        );

      return index;
    };
    const cols = {
      id: colOf(map.external_order_id),
      date: colOf(map.line_date),
      type: colOf(map.line_type),
      gross: colOf(map.gross_amount),
      comm: colOf(map.commission_amount),
      tax: colOf(map.commission_tax),
      promo: colOf(map.promo_amount),
      fee: colOf(map.fee_amount),
      net: colOf(map.net_amount),
    };

    if (cols.net < 0)
      fail('DLV_STATEMENT_COLUMN_MISSING', 'net_amount must be mapped.');

    const cell = (r: string[], i: number): string | undefined =>
      i >= 0 ? r[i] : undefined;
    const lines: ParsedLine[] = rows.slice(1).map((r, idx) => {
      const no = idx + 1;
      const typeRaw = (cell(r, cols.type) ?? 'order').trim().toLowerCase();
      const dateRaw = (cell(r, cols.date) ?? '').trim().slice(0, 10);

      return {
        line_type: TYPES.includes(typeRaw) ? typeRaw : 'adjustment',
        external_order_id: (cell(r, cols.id) ?? '').trim() || null,
        line_date: /^\d{4}-\d{2}-\d{2}$/.test(dateRaw) ? dateRaw : null,
        gross_amount: money(cell(r, cols.gross), 'gross', no),
        commission_amount: money(cell(r, cols.comm), 'commission', no),
        commission_tax: money(cell(r, cols.tax), 'tax', no),
        promo_amount: money(cell(r, cols.promo), 'promo', no),
        fee_amount: money(cell(r, cols.fee), 'fee', no),
        net_amount: money(cell(r, cols.net), 'net', no),
        raw: Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])),
      };
    });

    return this.store(
      {
        provider_id: dto.provider_id,
        branch_id: dto.branch_id,
        period_from: dto.period_from,
        period_to: dto.period_to,
        source: 'csv',
        file_name: dto.file_name ?? null,
        hash: createHash('sha256').update(dto.csv_text).digest('hex'),
        declared: dto.declared_payout ?? null,
        accept_unbalanced: dto.accept_unbalanced ?? false,
      },
      lines,
      user.claims.sub,
      scope,
    );
  }

  async importManual(
    dto: ManualStatementDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);

    const lines: ParsedLine[] = dto.lines.map((l) => ({
      line_type: l.line_type ?? 'order',
      external_order_id: l.external_order_id ?? null,
      line_date: l.line_date ?? null,
      gross_amount: d(l.gross_amount),
      commission_amount: d(l.commission_amount),
      commission_tax: d(l.commission_tax),
      promo_amount: d(l.promo_amount),
      fee_amount: d(l.fee_amount),
      net_amount: d(l.net_amount),
      raw: null,
    }));

    return this.store(
      {
        provider_id: dto.provider_id,
        branch_id: dto.branch_id,
        period_from: dto.period_from,
        period_to: dto.period_to,
        source: 'manual',
        file_name: null,
        hash: createHash('sha256').update(JSON.stringify(dto)).digest('hex'),
        declared: dto.declared_payout ?? null,
        accept_unbalanced: dto.accept_unbalanced ?? false,
      },
      lines,
      user.claims.sub,
      scope,
    );
  }

  private async store(
    head: {
      provider_id: string;
      branch_id: string;
      period_from: string;
      period_to: string;
      source: 'csv' | 'manual';
      file_name: string | null;
      hash: string;
      declared: number | null;
      accept_unbalanced: boolean;
    },
    lines: ParsedLine[],
    userId: string,
    scope: DataScope,
  ) {
    if (head.period_to < head.period_from)
      fail('DLV_PERIOD_INVALID', 'period_to is before period_from.');

    const settings = await loadSettings(this.db);
    const branch = await first<{ currency_code: string }>(
      this.db
        .from(`${S}.branches`)
        .select('currency_code')
        .where({ id: head.branch_id }),
    );
    const netSum = lines.reduce((s, l) => s.plus(l.net_amount), d(0));
    const diff = head.declared === null ? null : netSum.minus(head.declared);
    const balanced =
      diff === null || diff.abs().lte(settings.rounding_tolerance);

    if (!balanced && !head.accept_unbalanced) {
      fail(
        'DLV_STATEMENT_UNBALANCED',
        'The lines do not add up to the declared payout.',
        {
          lines_net_total: m4(netSum),
          declared_payout: m4(head.declared as number),
          difference: m4(diff),
        },
      );
    }

    const locked = await first<{ id: string; status: string }>(
      this.db
        .from(`${S}.dlv_cycles`)
        .select('id', 'status')
        .where({
          provider_id: head.provider_id,
          branch_id: head.branch_id,
          period_from: head.period_from,
          period_to: head.period_to,
        })
        .whereNot({ status: 'voided' }),
    );

    if (locked && ['posted', 'closed'].includes(locked.status)) {
      throw new ConflictException({
        code: 'DLV_CYCLE_LOCKED_PERIOD',
        message: 'This period already has a posted settlement cycle.',
        cycle_id: locked.id,
      });
    }

    const dup = await first<{ id: string }>(
      this.db
        .from(`${S}.dlv_statements`)
        .select('id')
        .where({
          provider_id: head.provider_id,
          branch_id: head.branch_id,
          period_from: head.period_from,
          period_to: head.period_to,
          file_hash: head.hash,
        })
        .whereNull('voided_at'),
    );

    if (dup) {
      throw new ConflictException({
        code: 'DLV_STATEMENT_DUPLICATE',
        message: 'This statement was already imported for the period.',
        statement_id: dup.id,
      });
    }

    const id = await this.db.transaction(async (trx) => {
      let cycleId = locked?.id ?? null;

      if (!cycleId) {
        const seq = await trx.raw<{ rows: { n: string }[] }>(
          `SELECT nextval('${S}.dlv_cycle_no_seq')::text AS n`,
        );
        const [cycle] = await trx('dlv_cycles')
          .withSchema(S)
          .insert({
            cycle_no: `CYC-${seq.rows[0].n.padStart(6, '0')}`,
            provider_id: head.provider_id,
            branch_id: head.branch_id,
            period_from: head.period_from,
            period_to: head.period_to,
            currency_code: branch?.currency_code ?? 'JOD',
            created_by: userId,
          })
          .returning<{ id: string }[]>('id');

        cycleId = cycle.id;
      }

      const [st] = await trx('dlv_statements')
        .withSchema(S)
        .insert({
          provider_id: head.provider_id,
          branch_id: head.branch_id,
          cycle_id: cycleId,
          period_from: head.period_from,
          period_to: head.period_to,
          source: head.source,
          file_name: head.file_name,
          file_hash: head.hash,
          currency_code: branch?.currency_code ?? 'JOD',
          declared_payout: head.declared === null ? null : m4(head.declared),
          lines_net_total: m4(netSum),
          balance_diff: diff === null ? null : m4(diff),
          is_balanced: balanced,
          line_count: lines.length,
          imported_by: userId,
        })
        .returning<{ id: string }[]>('id');
      let no = 0;

      for (const l of lines) {
        no += 1;
        await trx('dlv_statement_lines')
          .withSchema(S)
          .insert({
            statement_id: st.id,
            line_no: no,
            line_type: l.line_type,
            external_order_id: l.external_order_id,
            line_date: l.line_date,
            gross_amount: m4(l.gross_amount),
            commission_amount: m4(l.commission_amount),
            commission_tax: m4(l.commission_tax),
            promo_amount: m4(l.promo_amount),
            fee_amount: m4(l.fee_amount),
            net_amount: m4(l.net_amount),
            raw: l.raw ? JSON.stringify(l.raw) : null,
          });
      }

      return st.id;
    });

    return this.get(id, scope);
  }

  /* ------------------------------ reads ----------------------------- */

  async list(
    query: ListStatementsQueryDto,
    scope: DataScope,
  ): Promise<Page<Record<string, unknown>>> {
    const { page, limit, offset } = pageOf(query.page, query.limit);
    const base = this.db.from(`${S}.dlv_statements as s`);

    applyScope(base, scope, 's.branch_id');
    if (query.provider_id) void base.where('s.provider_id', query.provider_id);
    if (query.branch_id) void base.where('s.branch_id', query.branch_id);

    const total = await first<{ count: string }>(
      base.clone().count('s.id as count'),
    );
    const items = await many<Record<string, unknown>>(
      base
        .clone()
        .select('s.*')
        .orderBy('s.imported_at', 'desc')
        .limit(limit)
        .offset(offset),
    );

    return { items, total: Number(total?.count ?? 0), page, limit };
  }

  async loadStatement(id: string, db: Knex | Trx = this.db) {
    const st = await first<
      Record<string, unknown> & {
        branch_id: string;
        cycle_id: string | null;
        provider_id: string;
        status: string;
      }
    >(db.from(`${S}.dlv_statements`).select('*').where({ id }));

    if (!st) {
      throw new NotFoundException({
        code: 'DLV_STATEMENT_NOT_FOUND',
        message: 'Statement was not found.',
      });
    }

    return st;
  }

  async get(id: string, scope: DataScope) {
    const st = await this.loadStatement(id);

    assertBranchInScope(scope, st.branch_id);

    return st;
  }

  async lines(
    id: string,
    query: StatementLinesQueryDto,
    scope: DataScope,
  ): Promise<Page<Record<string, unknown>>> {
    await this.get(id, scope);

    const { page, limit, offset } = pageOf(query.page, query.limit);
    const base = this.db
      .from(`${S}.dlv_statement_lines`)
      .where({ statement_id: id });

    if (query.match_status)
      void base.whereIn('match_status', query.match_status.split(','));

    const total = await first<{ count: string }>(
      base.clone().count('id as count'),
    );
    const items = await many<Record<string, unknown>>(
      base.clone().select('*').orderBy('line_no').limit(limit).offset(offset),
    );

    return { items, total: Number(total?.count ?? 0), page, limit };
  }

  async voidStatement(id: string, scope: DataScope) {
    const st = await this.get(id, scope);

    if (st.cycle_id) {
      const cycle = await first<{ status: string }>(
        this.db
          .from(`${S}.dlv_cycles`)
          .select('status')
          .where({ id: st.cycle_id }),
      );

      if (cycle && ['posted', 'closed'].includes(cycle.status)) {
        throw new ConflictException({
          code: 'DLV_CYCLE_LOCKED_PERIOD',
          message: 'The settlement cycle is posted; reverse it first.',
        });
      }
    }

    await this.db('dlv_statements')
      .withSchema(S)
      .where({ id })
      .update({ voided_at: new Date(), status: 'voided' });

    return this.loadStatement(id);
  }
}
