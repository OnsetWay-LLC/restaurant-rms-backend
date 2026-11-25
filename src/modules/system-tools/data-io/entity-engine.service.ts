import { createHash } from 'node:crypto';

import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { parseCsv } from '../common/csv-reader';
import { buildCsv } from '../common/csv-writer';
import { CSV_CONTENT_TYPE, XLSX_CONTENT_TYPE } from '../common/send-file';
import { readXlsx } from '../common/xlsx-reader';
import { buildXlsx } from '../common/xlsx-writer';
import { ZipFormatError } from '../common/zip';
import type { Row } from '../common/rows';
import type { ExportColumn, ExporterDef } from '../export/export.types';

import { DATA_ENTITIES } from './data-entities';
import type { DataEntityDef, EntityColumn } from './data-entities';
import { buildRecipeExporter } from './recipe-export';

const APP = 'app';
const TRUE_WORDS = new Set(['true', 'yes', 'y', '1', 'نعم']);
const FALSE_WORDS = new Set(['false', 'no', 'n', '0', 'لا']);
const TOUCH_UPDATED_AT = new Set([
  'mnu_categories',
  'mnu_items',
  'mnu_modifier_groups',
  'mnu_modifier_options',
  'tbl_sections',
  'tbl_tables',
  'org_departments',
  'hr_positions',
  'att_leave_types',
  'qlt_waste_reasons',
  'mnu_item_branch_prices',
  'mnu_item_channel_prices',
  'org_cost_centers',
  'acc_cost_centers',
  'whs_locations',
  'tax_exemption_reasons',
  'crm_vip_tiers',
  'acc_fa_categories',
  'att_shift_templates',
]);
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RESULT_ROWS = 1000;

export type DuplicatePolicy = 'insert_only' | 'skip' | 'upsert';

export interface EngineOptions {
  on_duplicate: DuplicatePolicy;
  all_or_nothing: boolean;
  max_rows: number;
}

export interface EngineRowError {
  row: number;
  column: string | null;
  message: string;
}

export interface EngineRowResult {
  row: number;
  status: 'inserted' | 'updated' | 'skipped' | 'failed' | 'invalid';
  id: string | null;
  message: string | null;
}

export interface EngineReport {
  entity: string;
  dry_run: boolean;
  committed: boolean;
  on_duplicate: DuplicatePolicy;
  all_or_nothing: boolean;
  total_rows: number;
  valid_rows: number;
  invalid_rows: number;
  inserted: number;
  updated: number;
  skipped: number;
  failed: number;
  ignored_columns: string[];
  errors: EngineRowError[];
  results: EngineRowResult[];
  file_sha256: string;
}

interface PreparedRow {
  row: number;
  db: Record<string, unknown>;
  keyValues: Record<string, unknown>;
  label: string;
}

class ImportRollback extends Error {
  constructor(readonly report: EngineReport) {
    super('rollback');
  }
}

function normalizeHeader(value: string): string {
  return value
    .trim()
    .replace(/\*$/, '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function unguard(value: string): string {
  return /^'[=+\-@]/.test(value) ? value.slice(1) : value;
}

function localDate(value: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');

  return `${String(value.getFullYear())}-${p(value.getMonth() + 1)}-${p(value.getDate())}`;
}

function exportType(column: EntityColumn): ExportColumn['type'] {
  if (column.type === 'boolean') return 'boolean';
  if (column.type === 'date') return 'date';
  if (column.xlsx) return column.xlsx;
  if (column.type === 'integer') return 'integer';

  return undefined;
}

export function buildEntityExporter(def: DataEntityDef): ExporterDef {
  const filters: ExporterDef['filters'] = [];

  if (def.date_column) {
    filters.push(
      {
        name: 'from',
        type: 'date',
        description: 'YYYY-MM-DD, start of the period.',
      },
      {
        name: 'to',
        type: 'date',
        description: 'YYYY-MM-DD, end of the period.',
      },
    );
  }

  if (def.branch_column) {
    filters.push({
      name: 'branch_id',
      type: 'uuid',
      description: 'One branch (inside your scope).',
    });
  }

  return {
    key: def.key,
    title: def.title,
    title_ar: def.title_ar,
    module: def.module,
    permission: def.permission_view,
    filters,
    load: async (raw, ctx) => {
      const knex = ctx.get(DatabaseService).getConnection();
      const cap = Number(
        ctx.get(ConfigService).get<string>('EXPORT_MAX_ROWS') ?? '50000',
      );
      const maxRows = Number.isFinite(cap)
        ? Math.min(500000, Math.max(100, cap))
        : 50000;
      const query = knex(def.table).withSchema(APP).select<Row[]>('*');

      if (def.branch_column) {
        applyBranchScope(query, `${def.table}.${def.branch_column}`, ctx.scope);

        if (raw.branch_id && UUID_RE.test(raw.branch_id)) {
          void query.where(`${def.table}.${def.branch_column}`, raw.branch_id);
        }
      }

      if (def.date_column) {
        if (raw.from && DATE_RE.test(raw.from)) {
          void query.where(def.date_column, '>=', raw.from);
        }

        if (raw.to && DATE_RE.test(raw.to)) {
          void query.whereRaw(`?? < (?::date + 1)`, [def.date_column, raw.to]);
        }
      }

      const found = await query.orderBy(def.order_by).limit(maxRows + 1);
      const truncated = found.length > maxRows;
      const rows = found.slice(0, maxRows);
      const labels = await refLabels(def, knex);
      const out: Row[] = rows.map((row) => {
        const item: Row = {};

        for (const column of def.columns) {
          const value = row[column.db];

          if (column.type === 'ref') {
            item[column.name] =
              typeof value === 'string'
                ? (labels.get(`${column.name}:${value}`) ?? value)
                : null;
          } else if (value instanceof Date && column.type === 'date') {
            item[column.name] = localDate(value);
          } else {
            item[column.name] = value;
          }
        }

        return item;
      });

      return {
        truncated,
        sheets: [
          {
            name: def.title,
            name_ar: def.title_ar,
            columns: def.columns.map((c) => ({
              key: c.name,
              header: c.name,
              header_ar: c.ar,
              type: exportType(c),
              width: c.type === 'ref' ? 18 : undefined,
            })),
            rows: out,
          },
        ],
      };
    },
  };
}

async function refLabels(
  def: DataEntityDef,
  knex: Knex,
): Promise<Map<string, string>> {
  const labels = new Map<string, string>();

  for (const column of def.columns) {
    if (column.type !== 'ref' || !column.ref) continue;

    const rows = await knex(column.ref.table)
      .withSchema(APP)
      .select<Row[]>('id', column.ref.key);

    for (const row of rows) {
      const id = row.id;
      const key = row[column.ref.key];

      if (
        typeof id === 'string' &&
        (typeof key === 'string' || typeof key === 'number')
      ) {
        labels.set(`${column.name}:${id}`, String(key));
      }
    }
  }

  return labels;
}

@Injectable()
export class EntityEngineService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  importColumns(def: DataEntityDef): EntityColumn[] {
    return def.columns.filter((c) => c.readonly !== true);
  }

  /* ------------------------------ template --------------------------- */

  template(
    def: DataEntityDef,
    format: 'xlsx' | 'csv',
  ): { filename: string; contentType: string; data: Buffer } {
    const columns = this.importColumns(def);
    const headers = columns.map((c) => c.name);

    if (format === 'csv') {
      return {
        filename: `${def.key}-import-template.csv`,
        contentType: CSV_CONTENT_TYPE,
        data: buildCsv(headers, []),
      };
    }

    return {
      filename: `${def.key}-import-template.xlsx`,
      contentType: XLSX_CONTENT_TYPE,
      data: buildXlsx([
        {
          name: 'Template',
          columns: headers.map((header) => ({ header, width: 24 })),
          rows: [columns.map((c) => c.example)],
        },
        {
          name: 'Instructions',
          columns: [
            { header: 'Column', width: 26 },
            { header: 'Required', width: 10 },
            { header: 'Type', width: 12 },
            { header: 'الوصف', width: 46 },
            { header: 'Example', width: 24 },
          ],
          rows: columns.map((c) => [
            c.name,
            c.required ? 'yes' : 'no',
            c.type === 'ref' ? `code of ${c.ref?.table ?? ''}` : c.type,
            c.desc,
            c.example,
          ]),
          autoFilter: false,
        },
      ]),
    };
  }

  /* ------------------------------- import ---------------------------- */

  private readTable(
    file: Buffer,
    sheet: string | undefined,
    maxRows: number,
  ): string[][] {
    const isZip = file[0] === 0x50 && file[1] === 0x4b;

    try {
      const rows = isZip
        ? readXlsx(file, sheet, { maxRows: maxRows + 50 }).rows
        : parseCsv(file);

      return rows.map((r) => r.map(unguard));
    } catch (error) {
      if (error instanceof ZipFormatError) {
        throw new UnprocessableEntityException({
          code: 'IMPORT_FILE_INVALID',
          message: error.message,
        });
      }

      throw error;
    }
  }

  private parseValue(
    column: EntityColumn,
    raw: string,
  ): { value?: unknown; error?: string } {
    switch (column.type) {
      case 'text':
      case 'ref':
        if (column.max !== undefined && raw.length > column.max) {
          return {
            error: `${column.name} is longer than ${String(column.max)} characters.`,
          };
        }

        if (
          column.type === 'text' &&
          column.min !== undefined &&
          raw.length < column.min
        ) {
          return {
            error: `${column.name} must be at least ${String(column.min)} characters.`,
          };
        }

        return { value: raw };
      case 'integer': {
        if (!/^-?\d+$/.test(raw))
          return { error: `${column.name} must be a whole number.` };

        const n = Number(raw);

        if (
          (column.min !== undefined && n < column.min) ||
          (column.maxValue !== undefined && n > column.maxValue)
        ) {
          return { error: `${column.name} is out of range.` };
        }

        return { value: n };
      }
      case 'decimal': {
        if (!/^-?\d+(\.\d+)?$/.test(raw))
          return { error: `${column.name} must be a number.` };

        const scale = column.scale ?? 4;
        const fraction = raw.split('.')[1] ?? '';

        if (fraction.length > scale) {
          return {
            error: `${column.name} allows at most ${String(scale)} decimals.`,
          };
        }

        const n = Number(raw);

        if (
          (column.min !== undefined && n < column.min) ||
          (column.maxValue !== undefined && n > column.maxValue)
        ) {
          return { error: `${column.name} is out of range.` };
        }

        return { value: raw };
      }
      case 'boolean': {
        const word = raw.toLowerCase();

        if (TRUE_WORDS.has(word)) return { value: true };
        if (FALSE_WORDS.has(word)) return { value: false };

        return { error: `${column.name} must be true or false.` };
      }
      case 'date': {
        const valid =
          DATE_RE.test(raw) &&
          new Date(`${raw}T00:00:00Z`).toISOString().slice(0, 10) === raw;

        return valid
          ? { value: raw }
          : { error: `${column.name} must be a date YYYY-MM-DD.` };
      }
      case 'enum': {
        const match = (column.values ?? []).find(
          (v) => v === raw.toLowerCase(),
        );

        return match
          ? { value: match }
          : {
              error: `${column.name} must be one of: ${(column.values ?? []).join(', ')}.`,
            };
      }
      case 'list': {
        const words = [
          ...new Set(
            raw
              .split(/[,;|]/)
              .map((w) => w.trim().toLowerCase())
              .filter((w) => w !== ''),
          ),
        ];
        const allowed = column.values ?? [];
        const bad = words.filter((w) => !allowed.includes(w));

        if (words.length === 0)
          return { error: `${column.name} needs at least one value.` };

        return bad.length > 0
          ? {
              error: `${column.name} has unknown values (${bad.join(', ')}); allowed: ${allowed.join(', ')}.`,
            }
          : { value: words };
      }
    }
  }

  /* validate + (dry-run or real) commit of one file */
  async run(
    def: DataEntityDef,
    file: Buffer,
    fileName: string,
    sheet: string | undefined,
    options: EngineOptions,
    dryRun: boolean,
  ): Promise<EngineReport> {
    if (!def.import) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_NOT_SUPPORTED',
        message: `'${def.key}' can be exported but not imported.`,
      });
    }

    if (options.on_duplicate === 'upsert' && !def.upsert) {
      throw new UnprocessableEntityException({
        code: 'UPSERT_NOT_SUPPORTED',
        message: `'${def.key}' does not support updating existing rows.`,
      });
    }

    const table = this.readTable(file, sheet, options.max_rows);

    if (table.length === 0) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_FILE_EMPTY',
        message: 'The file has no header row.',
      });
    }

    const columns = this.importColumns(def);
    const headers = table[0].map(normalizeHeader);
    const known = new Set(columns.map((c) => c.name));
    const missing = columns
      .filter((c) => c.required && !headers.includes(c.name))
      .map((c) => c.name);

    if (missing.length > 0) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_COLUMNS_MISSING',
        message: `Missing required column(s): ${missing.join(', ')}.`,
        missing,
      });
    }

    const dataRows: { row: number; cells: Record<string, string> }[] = [];

    table.slice(1).forEach((cells, index) => {
      if (cells.every((c) => c.trim() === '')) return;

      const values: Record<string, string> = {};

      headers.forEach((header, i) => {
        if (known.has(header)) values[header] = (cells[i] ?? '').trim();
      });
      dataRows.push({ row: index + 2, cells: values });
    });

    if (dataRows.length === 0) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_FILE_EMPTY',
        message: 'The file has a header but no data rows.',
      });
    }

    if (dataRows.length > options.max_rows) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_TOO_MANY_ROWS',
        message: `A file may have at most ${String(options.max_rows)} rows; split it.`,
      });
    }

    const knex = this.db();
    const refData = await this.loadRefs(def, knex);
    const errors: EngineRowError[] = [];
    const prepared: PreparedRow[] = [];
    const seen = new Map<string, number>();

    for (const entry of dataRows) {
      const rowErrors: string[] = [];
      const colErrors: EngineRowError[] = [];
      const db: Record<string, unknown> = {};
      const byName: Record<string, unknown> = {};
      const pendingScoped: EntityColumn[] = [];

      const fail = (column: string | null, message: string): void => {
        colErrors.push({ row: entry.row, column, message });
      };

      for (const column of columns) {
        const raw = entry.cells[column.name] ?? '';

        if (raw === '') {
          if (column.required) fail(column.name, `${column.name} is required.`);
          continue;
        }

        const parsed = this.parseValue(column, raw);

        if (parsed.error) {
          fail(column.name, parsed.error);
          continue;
        }

        if (column.type === 'ref') {
          if (column.ref?.scope) {
            pendingScoped.push(column);
            continue;
          }

          const matches =
            refData.byKey.get(`${column.name}`)?.get(raw.toLowerCase()) ?? [];

          if (matches.length === 0)
            fail(column.name, `${column.name} '${raw}' was not found.`);
          else if (matches.length > 1)
            fail(
              column.name,
              `${column.name} '${raw}' matches more than one row.`,
            );
          else {
            db[column.db] = matches[0].id;
            byName[column.name] = matches[0].id;
          }

          continue;
        }

        db[column.db] = parsed.value;
        byName[column.name] = parsed.value;
      }

      for (const column of pendingScoped) {
        const raw = entry.cells[column.name] ?? '';
        const scope = column.ref?.scope;
        const scopeId = scope ? byName[scope.rowColumn] : undefined;
        const matches = (
          refData.byKey.get(column.name)?.get(raw.toLowerCase()) ?? []
        ).filter((r) => scope !== undefined && r[scope.refColumn] === scopeId);

        if (matches.length === 0)
          fail(
            column.name,
            `${column.name} '${raw}' was not found for this branch.`,
          );
        else if (matches.length > 1)
          fail(
            column.name,
            `${column.name} '${raw}' matches more than one row.`,
          );
        else {
          db[column.db] = matches[0].id;
          byName[column.name] = matches[0].id;
        }
      }

      if (colErrors.length === 0 && def.derive) {
        const derived = def.derive(db, (t, id) => refData.byId.get(t)?.get(id));

        if (derived.error) rowErrors.push(derived.error);
        if (derived.set) Object.assign(db, derived.set);
      }

      if (
        def.key === 'menu-items' &&
        colErrors.length === 0 &&
        Number(db.base_price) <= 0
      ) {
        rowErrors.push('base_price must be greater than zero.');
      }

      const keyValues: Record<string, unknown> = {};
      const keyParts: string[] = [];

      for (const name of def.natural_key) {
        const column = columns.find((c) => c.name === name);
        const value = column ? db[column.db] : undefined;

        if (column) keyValues[column.db] = value ?? null;
        keyParts.push(
          typeof value === 'string'
            ? value.toLowerCase()
            : typeof value === 'number' ||
                typeof value === 'boolean' ||
                typeof value === 'bigint'
              ? String(value)
              : '',
        );
      }

      const nk = keyParts.join('\u0001');

      if (colErrors.length === 0 && rowErrors.length === 0) {
        const first = seen.get(nk);

        if (first !== undefined)
          rowErrors.push(`Duplicate of row ${String(first)} in the same file.`);
        else seen.set(nk, entry.row);
      }

      for (const message of rowErrors) fail(null, message);
      errors.push(...colErrors);

      if (colErrors.length === 0) {
        prepared.push({ row: entry.row, db, keyValues, label: nk });
      }
    }

    const invalidRows = new Set(errors.map((e) => e.row));
    const valid = prepared.filter((p) => !invalidRows.has(p.row));
    const report: EngineReport = {
      entity: def.key,
      dry_run: dryRun,
      committed: false,
      on_duplicate: options.on_duplicate,
      all_or_nothing: options.all_or_nothing,
      total_rows: dataRows.length,
      valid_rows: valid.length,
      invalid_rows: invalidRows.size,
      inserted: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      ignored_columns: table[0]
        .map(normalizeHeader)
        .filter((h) => h !== '' && !known.has(h)),
      errors,
      results: [],
      file_sha256: createHash('sha256').update(file).digest('hex'),
    };

    for (const row of invalidRows) {
      report.results.push({
        row,
        status: 'invalid',
        id: null,
        message: 'The row has validation errors.',
      });
    }

    if (invalidRows.size > 0 && options.all_or_nothing) {
      throw new UnprocessableEntityException({
        code: dryRun ? 'IMPORT_VALIDATION_FAILED' : 'IMPORT_REJECTED',
        message:
          'The file has invalid rows; nothing was written (all-or-nothing).',
        report: this.trim(report),
      });
    }

    try {
      await knex.transaction(async (trx) => {
        for (const item of valid) {
          await this.writeRow(def, trx, item, options, report);
        }

        const rollback =
          dryRun || (options.all_or_nothing && report.failed > 0);

        if (rollback) throw new ImportRollback(report);

        report.committed = true;
      });
    } catch (error) {
      if (!(error instanceof ImportRollback)) throw error;
    }

    report.results.sort((a, b) => a.row - b.row);

    if (!dryRun && options.all_or_nothing && report.failed > 0) {
      report.inserted = 0;
      report.updated = 0;
      throw new UnprocessableEntityException({
        code: 'IMPORT_ROLLED_BACK',
        message:
          'A row failed; the whole import was rolled back (all-or-nothing).',
        report: this.trim(report),
      });
    }

    return this.trim(report);
  }

  private trim(report: EngineReport): EngineReport {
    return {
      ...report,
      errors: report.errors.slice(0, 500),
      results: report.results.slice(0, MAX_RESULT_ROWS),
    };
  }

  private async writeRow(
    def: DataEntityDef,
    trx: Knex.Transaction,
    item: PreparedRow,
    options: EngineOptions,
    report: EngineReport,
  ): Promise<void> {
    try {
      await trx.transaction(async (sp) => {
        const find = sp(def.table).withSchema(APP).select<Row[]>('*');

        for (const [column, value] of Object.entries(item.keyValues)) {
          const sample = def.columns.find((c) => c.db === column);

          if (value === null || value === undefined)
            void find.whereNull(column);
          else if (sample?.type === 'text')
            void find.whereRaw('lower(??) = lower(?)', [
              column,
              String(value as string | number | boolean),
            ]);
          else void find.where(column, value as string | number | boolean);
        }

        const existing = await find.first();

        if (existing) {
          if (options.on_duplicate === 'insert_only') {
            throw new UnprocessableEntityException({
              code: 'DUPLICATE_EXISTS',
              message: 'A row with the same key already exists.',
            });
          }

          if (options.on_duplicate === 'skip') {
            report.skipped += 1;
            report.results.push({
              row: item.row,
              status: 'skipped',
              id: String(existing.id),
              message: 'Already exists.',
            });

            return;
          }

          if (
            def.protect &&
            existing[def.protect.column] === def.protect.value
          ) {
            throw new UnprocessableEntityException({
              code: 'ROW_PROTECTED',
              message: def.protect.message,
            });
          }

          const patch: Record<string, unknown> = { ...item.db };

          for (const column of Object.keys(item.keyValues))
            delete patch[column];

          if (TOUCH_UPDATED_AT.has(def.table)) patch.updated_at = new Date();

          if (Object.keys(patch).length > 0) {
            await sp(def.table)
              .withSchema(APP)
              .where({ id: existing.id as string })
              .update(patch);
          }

          report.updated += 1;
          report.results.push({
            row: item.row,
            status: 'updated',
            id: String(existing.id),
            message: null,
          });

          return;
        }

        const inserted = await sp(def.table)
          .withSchema(APP)
          .insert({ ...(def.insert_defaults ?? {}), ...item.db })
          .returning<{ id: string }[]>('id');

        report.inserted += 1;
        report.results.push({
          row: item.row,
          status: 'inserted',
          id: inserted[0]?.id ?? null,
          message: null,
        });
      });
    } catch (error) {
      report.failed += 1;

      const body =
        error instanceof UnprocessableEntityException
          ? (error.getResponse() as { code?: string; message?: string })
          : null;

      report.results.push({
        row: item.row,
        status: 'failed',
        id: null,
        message:
          body?.message ??
          (error instanceof Error
            ? error.message.slice(0, 300)
            : 'Unexpected error.'),
      });
    }
  }

  private async loadRefs(
    def: DataEntityDef,
    knex: Knex,
  ): Promise<{
    byKey: Map<string, Map<string, Row[]>>;
    byId: Map<string, Map<string, Row>>;
  }> {
    const byKey = new Map<string, Map<string, Row[]>>();
    const byId = new Map<string, Map<string, Row>>();
    const loaded = new Map<string, Row[]>();

    for (const column of def.columns) {
      if (column.type !== 'ref' || !column.ref || column.readonly) continue;

      let rows = loaded.get(column.ref.table);

      if (!rows) {
        rows = await knex(column.ref.table)
          .withSchema(APP)
          .select<Row[]>('*')
          .limit(100000);
        loaded.set(column.ref.table, rows);

        const ids = new Map<string, Row>();

        for (const row of rows) ids.set(String(row.id), row);
        byId.set(column.ref.table, ids);
      }

      const map = new Map<string, Row[]>();

      for (const row of rows) {
        const key = row[column.ref.key];

        if (typeof key !== 'string') continue;

        const list = map.get(key.toLowerCase()) ?? [];

        list.push(row);
        map.set(key.toLowerCase(), list);
      }

      byKey.set(column.name, map);
    }

    return { byKey, byId };
  }
}

/* Q2: the recipes export carries the ingredients (own exporter) */
export const DATA_ENTITY_EXPORTERS: ExporterDef[] = DATA_ENTITIES.map((def) =>
  def.key === 'recipes' ? buildRecipeExporter(def) : buildEntityExporter(def),
);
