import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { DatabaseService } from '../../../database/database.service';
import { ExportService } from '../../system-tools/export/export.service';
import { EXPORTERS } from '../../system-tools/export/exporters';
import type {
  CustomColumnDto,
  CustomFilterDto,
  CustomReportDto,
} from '../dto/report-output.dto';
import type {
  PrintCell,
  PrintColumn,
  PrintColumnType,
  PrintDocument,
} from '../print/report-print.types';

const APP = 'app';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ROWS = 20000;
const RESERVED_FILTERS = new Set([
  'date_from',
  'date_to',
  'branch_id',
  'lang',
  'format',
  'orientation',
]);

export interface CustomReportRow {
  id: string;
  code: string;
  group_key: string;
  module: string;
  title: string;
  title_ar: string;
  description: string | null;
  description_ar: string | null;
  permission: string;
  scope: 'any' | 'tenant';
  source_type: 'export' | 'view';
  source_key: string;
  columns: CustomColumnDto[];
  filters: CustomFilterDto[];
  totals: string[];
  date_column: string | null;
  branch_column: string | null;
  order_by: string | null;
  orientation: 'portrait' | 'landscape' | null;
  sort_order: number;
  is_active: boolean;
  source_note: string | null;
  created_by: string | null;
  created_at: Date;
  updated_by: string | null;
  updated_at: Date | null;
}

/* the same shape the catalog uses, so the screen needs one renderer */
export interface CustomCatalogItem {
  code: string;
  group: string;
  module: string;
  title: string;
  title_ar: string;
  description: string;
  description_ar: string;
  permission: string;
  kind: 'custom';
  runnable: true;
  printable: true;
  params: {
    name: string;
    type: string;
    required: boolean;
    values: string[] | null;
    description: string;
    description_ar: string;
  }[];
  source_type: 'export' | 'view';
  source_key: string;
}

export interface CustomPreview {
  columns: PrintColumn[];
  rows: Record<string, PrintCell>[];
  truncated: boolean;
}

function invalid(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): UnprocessableEntityException {
  return new UnprocessableEntityException({ code, message, ...extra });
}

function localDate(value: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');

  return `${String(value.getFullYear())}-${p(value.getMonth() + 1)}-${p(value.getDate())}`;
}

function cellOf(value: unknown, type: PrintColumnType | undefined): PrintCell {
  if (value === null || value === undefined) return null;
  if (value instanceof Date)
    return type === 'date' ? localDate(value) : value.toISOString();
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return value;
  if (typeof value === 'bigint') return value.toString();

  return JSON.stringify(value);
}

@Injectable()
export class CustomReportsService {
  private readonly guard: PermissionGuard;

  constructor(
    reflector: Reflector,
    private readonly moduleRef: ModuleRef,
    private readonly databaseService: DatabaseService,
  ) {
    this.guard = new PermissionGuard(reflector);
  }

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ permissions ------------------------ */

  scopeOf(
    user: AuthenticatedUserContext,
    row: CustomReportRow,
  ): DataScope | null {
    try {
      const scope = this.guard.resolveDataScope(
        user.authorization.assignments,
        row.permission,
      );

      if (row.scope === 'tenant' && !scope.all_branches) return null;

      return scope;
    } catch {
      return null;
    }
  }

  private requireScope(
    user: AuthenticatedUserContext,
    row: CustomReportRow,
  ): DataScope {
    const scope = this.scopeOf(user, row);

    if (!scope) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'PERMISSION_DENIED',
        message: `Permission '${row.permission}' is required.`,
        required_permission: row.permission,
      });
    }

    return scope;
  }

  /* ------------------------------ queries ---------------------------- */

  async list(includeInactive: boolean): Promise<CustomReportRow[]> {
    const q = this.db()('rpt_custom_reports')
      .withSchema(APP)
      .select<CustomReportRow[]>('*');

    if (!includeInactive) void q.where({ is_active: true });

    return q.orderBy([
      { column: 'sort_order', order: 'asc' },
      { column: 'code', order: 'asc' },
    ]);
  }

  async find(code: string): Promise<CustomReportRow | undefined> {
    return this.db()('rpt_custom_reports')
      .withSchema(APP)
      .where({ code, is_active: true })
      .select<CustomReportRow[]>('*')
      .first();
  }

  async get(id: string): Promise<CustomReportRow> {
    const row = await this.db()('rpt_custom_reports')
      .withSchema(APP)
      .where({ id })
      .select<CustomReportRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CUSTOM_REPORT_NOT_FOUND',
        message: 'The report definition was not found.',
      });
    }

    return row;
  }

  toCatalogItem(row: CustomReportRow): CustomCatalogItem {
    const params: CustomCatalogItem['params'] =
      row.source_type === 'view'
        ? [
            ...(row.date_column
              ? [
                  {
                    name: 'date_from',
                    type: 'date',
                    required: false,
                    values: null,
                    description: 'Start date',
                    description_ar: 'من تاريخ',
                  },
                  {
                    name: 'date_to',
                    type: 'date',
                    required: false,
                    values: null,
                    description: 'End date',
                    description_ar: 'إلى تاريخ',
                  },
                ]
              : []),
            ...(row.branch_column
              ? [
                  {
                    name: 'branch_id',
                    type: 'uuid',
                    required: false,
                    values: null,
                    description: 'Branch',
                    description_ar: 'الفرع',
                  },
                ]
              : []),
            ...row.filters.map((f) => ({
              name: f.name,
              type: f.type,
              required: f.required === true,
              values: f.values ?? null,
              description: f.label,
              description_ar: f.label_ar,
            })),
          ]
        : (EXPORTERS.find((e) => e.key === row.source_key)?.filters ?? []).map(
            (f) => ({
              name: f.name,
              type: f.type,
              required: f.required === true,
              values: null,
              description: f.description,
              description_ar: f.description,
            }),
          );

    return {
      code: row.code,
      group: row.group_key,
      module: row.module,
      title: row.title,
      title_ar: row.title_ar,
      description: row.description ?? row.title,
      description_ar: row.description_ar ?? row.title_ar,
      permission: row.permission,
      kind: 'custom',
      runnable: true,
      printable: true,
      params,
      source_type: row.source_type,
      source_key: row.source_key,
    };
  }

  /* ------------------------------ validation ------------------------- */

  private async viewColumns(view: string): Promise<Set<string>> {
    const result: { rows: { attname: string }[] } = await this.db().raw(
      `SELECT a.attname
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'app' AND c.relname = ? AND c.relkind IN ('v', 'm')
          AND a.attnum > 0 AND NOT a.attisdropped`,
      [view],
    );

    return new Set(result.rows.map((r) => r.attname));
  }

  /* checks a definition against the database; throws a 422 with a code */
  async validateDefinition(dto: CustomReportDto): Promise<void> {
    const permission = await this.db()('sec_permissions')
      .withSchema(APP)
      .where({ code: dto.permission, is_active: true })
      .select<{ id: string }[]>('id')
      .first();

    if (!permission) {
      throw invalid(
        'PERMISSION_UNKNOWN',
        `Permission '${dto.permission}' does not exist.`,
      );
    }

    const columns = dto.columns ?? [];
    const keys = new Set<string>();

    for (const c of columns) {
      if (keys.has(c.key))
        throw invalid('DUPLICATE_COLUMN', `Column '${c.key}' is listed twice.`);

      keys.add(c.key);
    }

    for (const t of dto.totals ?? []) {
      if (!keys.has(t))
        throw invalid(
          'TOTAL_COLUMN_UNKNOWN',
          `Totals column '${t}' is not one of the columns.`,
        );
    }

    if (dto.source_type === 'export') {
      if (!EXPORTERS.some((e) => e.key === dto.source_key)) {
        throw invalid(
          'EXPORT_SOURCE_UNKNOWN',
          `There is no export called '${dto.source_key}'.`,
        );
      }

      if (
        (dto.filters ?? []).length > 0 ||
        dto.date_column ||
        dto.branch_column ||
        dto.order_by
      ) {
        throw invalid(
          'EXPORT_SOURCE_OPTIONS',
          'filters, date_column, branch_column and order_by apply to view sources only.',
        );
      }

      return;
    }

    if (!/^rpt_v_[a-z0-9_]{1,55}$/.test(dto.source_key)) {
      throw invalid(
        'VIEW_NAME_INVALID',
        'A view source must be named rpt_v_<name> (lowercase letters, digits, underscore).',
      );
    }

    const available = await this.viewColumns(dto.source_key);

    if (available.size === 0) {
      throw invalid(
        'VIEW_NOT_FOUND',
        `The view app.${dto.source_key} does not exist (create it in a migration first).`,
      );
    }

    if (columns.length === 0) {
      throw invalid('COLUMNS_REQUIRED', 'A view report needs its column list.');
    }

    const wanted = [
      ...columns.map((c) => c.key),
      ...(dto.date_column ? [dto.date_column] : []),
      ...(dto.branch_column ? [dto.branch_column] : []),
      ...(dto.order_by ? [dto.order_by] : []),
      ...(dto.filters ?? []).map((f) => f.column),
    ];

    for (const name of wanted) {
      if (!available.has(name)) {
        throw invalid(
          'VIEW_COLUMN_NOT_FOUND',
          `The view has no column '${name}'.`,
          { available: [...available].sort() },
        );
      }
    }

    const seen = new Set<string>();

    for (const f of dto.filters ?? []) {
      if (RESERVED_FILTERS.has(f.name) || seen.has(f.name)) {
        throw invalid(
          'FILTER_NAME_INVALID',
          `Filter name '${f.name}' is reserved or repeated.`,
        );
      }

      if (f.type === 'enum' && (f.values ?? []).length === 0) {
        throw invalid(
          'FILTER_VALUES_REQUIRED',
          `Enum filter '${f.name}' needs its values.`,
        );
      }

      seen.add(f.name);
    }
  }

  /* ------------------------------ write ------------------------------ */

  private toInsert(
    dto: CustomReportDto,
    userId: string,
  ): Record<string, unknown> {
    return {
      code: dto.code,
      group_key: dto.group_key,
      module: dto.module ?? 'custom',
      title: dto.title,
      title_ar: dto.title_ar,
      description: dto.description ?? null,
      description_ar: dto.description_ar ?? null,
      permission: dto.permission,
      scope: dto.scope ?? 'any',
      source_type: dto.source_type,
      source_key: dto.source_key,
      columns: JSON.stringify(dto.columns ?? []),
      filters: JSON.stringify(dto.filters ?? []),
      totals: dto.totals ?? [],
      date_column: dto.date_column ?? null,
      branch_column: dto.branch_column ?? null,
      order_by: dto.order_by ?? null,
      orientation: dto.orientation ?? null,
      sort_order: dto.sort_order ?? 100,
      source_note: dto.source_note ?? null,
      updated_by: userId,
    };
  }

  async create(
    dto: CustomReportDto,
    user: AuthenticatedUserContext,
  ): Promise<CustomReportRow> {
    await this.validateDefinition(dto);

    if (
      await this.db()('rpt_custom_reports')
        .withSchema(APP)
        .where({ code: dto.code })
        .first()
    ) {
      throw new ConflictException({
        code: 'CUSTOM_REPORT_CODE_EXISTS',
        message: `A report '${dto.code}' already exists.`,
      });
    }

    const [row] = await this.db()('rpt_custom_reports')
      .withSchema(APP)
      .insert({
        ...this.toInsert(dto, user.claims.sub),
        created_by: user.claims.sub,
      })
      .returning<CustomReportRow[]>('*');

    return row;
  }

  async update(
    id: string,
    dto: CustomReportDto,
    user: AuthenticatedUserContext,
  ): Promise<{ before: CustomReportRow; after: CustomReportRow }> {
    const before = await this.get(id);

    if (before.code !== dto.code) {
      throw invalid(
        'CODE_IMMUTABLE',
        'The report code cannot be changed; create a new definition.',
      );
    }

    await this.validateDefinition(dto);

    const patch: Record<string, unknown> = {
      ...this.toInsert(dto, user.claims.sub),
      updated_at: new Date(),
    };

    delete patch.code;

    const [after] = await this.db()('rpt_custom_reports')
      .withSchema(APP)
      .where({ id })
      .update(patch)
      .returning<CustomReportRow[]>('*');

    return { before, after };
  }

  async setActive(
    id: string,
    active: boolean,
    user: AuthenticatedUserContext,
  ): Promise<CustomReportRow> {
    await this.get(id);

    const [row] = await this.db()('rpt_custom_reports')
      .withSchema(APP)
      .where({ id })
      .update({
        is_active: active,
        updated_at: new Date(),
        updated_by: user.claims.sub,
      })
      .returning<CustomReportRow[]>('*');

    return row;
  }

  /* ------------------------------ run -------------------------------- */

  private printColumns(row: CustomReportRow, lang: 'ar' | 'en'): PrintColumn[] {
    return row.columns.map((c) => ({
      key: c.key,
      label: lang === 'ar' ? c.label_ar : c.label,
      type: c.type,
      align: c.align,
    }));
  }

  private withTotals(
    columns: PrintColumn[],
    rows: Record<string, PrintCell>[],
    keys: string[],
  ): Record<string, PrintCell> | null {
    if (keys.length === 0) return null;

    const totals: Record<string, PrintCell> = {};

    for (const key of keys) {
      let acc = new Decimal(0);

      for (const r of rows) {
        const v = r[key];

        if (
          v !== null &&
          v !== undefined &&
          v !== '' &&
          typeof v !== 'boolean'
        ) {
          try {
            acc = acc.plus(new Decimal(v));
          } catch {
            /* a non numeric cell is not summed */
          }
        }
      }

      const type = columns.find((c) => c.key === key)?.type;

      totals[key] = type === 'integer' ? acc.toFixed(0) : acc.toFixed(4);
    }

    return totals;
  }

  /* the document for a definition; `params` come from the screen */
  async runDocument(
    row: CustomReportRow,
    params: Record<string, unknown>,
    lang: 'ar' | 'en',
    orientation: 'portrait' | 'landscape' | undefined,
    user: AuthenticatedUserContext,
  ): Promise<{ doc: PrintDocument; branchId: string | null }> {
    const scope = this.requireScope(user, row);
    const out =
      row.source_type === 'export'
        ? await this.runExport(row, params, lang, user)
        : await this.runView(row, params, lang, scope);
    const rows = out.rows;
    const doc: PrintDocument = {
      title: lang === 'ar' ? row.title_ar : row.title,
      description: lang === 'ar' ? row.description_ar : row.description,
      filters: out.filters,
      columns: out.columns,
      rows,
      totals: this.withTotals(out.columns, rows, row.totals),
      note: out.truncated
        ? lang === 'ar'
          ? 'التقرير جزئي: تم الوصول للحد الأقصى للصفوف، ضيّق الفلاتر.'
          : 'Partial report: the row limit was reached, narrow the filters.'
        : null,
      lang,
      orientation:
        orientation ??
        row.orientation ??
        (out.columns.length > 6 ? 'landscape' : 'portrait'),
    };

    return {
      doc,
      branchId:
        typeof params.branch_id === 'string' && UUID_RE.test(params.branch_id)
          ? params.branch_id
          : null,
    };
  }

  private async runExport(
    row: CustomReportRow,
    params: Record<string, unknown>,
    lang: 'ar' | 'en',
    user: AuthenticatedUserContext,
  ): Promise<{
    columns: PrintColumn[];
    rows: Record<string, PrintCell>[];
    filters: { label: string; value: string }[];
    truncated: boolean;
  }> {
    const raw: Record<string, string> = {};

    for (const [name, value] of Object.entries(params)) {
      if (
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean'
      ) {
        raw[name] = String(value);
      }
    }

    const exportService = this.moduleRef.get(ExportService, { strict: false });
    const part = await exportService.collectExport(row.source_key, raw, user);
    const table = part.tables[0];

    if (!table) {
      return {
        columns: this.printColumns(row, lang),
        rows: [],
        filters: [],
        truncated: part.truncated,
      };
    }

    const wanted = row.columns.length > 0 ? row.columns : null;
    let columns: PrintColumn[];
    let indexes: number[];

    if (wanted) {
      indexes = wanted.map((c) =>
        table.columns.findIndex((tc) => tc.key === c.key),
      );

      const missing = wanted.filter((_, i) => indexes[i] < 0).map((c) => c.key);

      if (missing.length > 0) {
        throw invalid(
          'CUSTOM_REPORT_COLUMN_MISSING',
          `The export has no column(s): ${missing.join(', ')}.`,
          {
            available: table.columns.map((c) => c.key),
          },
        );
      }

      columns = this.printColumns(row, lang).map((c, i) => ({
        ...c,
        type: c.type ?? this.typeOf(table.columns[indexes[i]].type),
      }));
    } else {
      indexes = table.columns.map((_, i) => i);
      columns = table.columns.map((c) => ({
        key: c.key,
        label: lang === 'ar' ? c.header_ar : c.header,
        type: this.typeOf(c.type),
      }));
    }

    const rows = table.rows.map((r) => {
      const out: Record<string, PrintCell> = {};

      columns.forEach((c, i) => {
        out[c.key] = cellOf(r[indexes[i]], c.type);
      });

      return out;
    });

    return {
      columns,
      rows,
      filters: Object.entries(part.filters).map(([label, value]) => ({
        label,
        value,
      })),
      truncated: part.truncated,
    };
  }

  private typeOf(type: string | undefined): PrintColumnType | undefined {
    switch (type) {
      case 'money':
      case 'number':
      case 'integer':
      case 'percent':
      case 'date':
      case 'datetime':
        return type;
      default:
        return undefined;
    }
  }

  private async runView(
    row: CustomReportRow,
    params: Record<string, unknown>,
    lang: 'ar' | 'en',
    scope: DataScope,
  ): Promise<{
    columns: PrintColumn[];
    rows: Record<string, PrintCell>[];
    filters: { label: string; value: string }[];
    truncated: boolean;
  }> {
    const columns = this.printColumns(row, lang);
    const query = this.db()(row.source_key)
      .withSchema(APP)
      .select<Record<string, unknown>[]>(row.columns.map((c) => c.key));
    const filters: { label: string; value: string }[] = [];
    const known = new Set<string>(['lang', 'orientation']);

    if (row.date_column) {
      known.add('date_from');
      known.add('date_to');

      for (const [name, op] of [
        ['date_from', '>='],
        ['date_to', '<='],
      ] as const) {
        const value = params[name];

        if (value === undefined || value === null || value === '') continue;

        if (typeof value !== 'string' || !DATE_RE.test(value)) {
          throw new BadRequestException({
            code: 'INVALID_FILTER',
            filter: name,
            message: `${name} must be YYYY-MM-DD.`,
          });
        }

        void query.where(row.date_column, op, value);
        filters.push({
          label:
            name === 'date_from'
              ? lang === 'ar'
                ? 'من تاريخ'
                : 'From'
              : lang === 'ar'
                ? 'إلى تاريخ'
                : 'To',
          value,
        });
      }
    }

    if (row.branch_column) {
      known.add('branch_id');
      applyBranchScope(query, row.branch_column, scope);

      const value = params.branch_id;

      if (typeof value === 'string' && value !== '') {
        if (!UUID_RE.test(value)) {
          throw new BadRequestException({
            code: 'INVALID_FILTER',
            filter: 'branch_id',
            message: 'branch_id must be a UUID.',
          });
        }

        void query.where(row.branch_column, value);
      }
    }

    for (const f of row.filters) {
      known.add(f.name);

      const value = params[f.name];

      if (value === undefined || value === null || value === '') {
        if (f.required === true) {
          throw new BadRequestException({
            code: 'INVALID_FILTER',
            filter: f.name,
            message: `${f.name} is required.`,
          });
        }

        continue;
      }

      const text =
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean' ||
        typeof value === 'bigint'
          ? String(value)
          : '';

      this.assertFilterValue(f, text);
      this.applyFilter(query, f, text);
      filters.push({
        label: lang === 'ar' ? f.label_ar : f.label,
        value: text,
      });
    }

    for (const name of Object.keys(params)) {
      if (!known.has(name)) {
        throw new BadRequestException({
          code: 'INVALID_FILTER',
          filter: name,
          message: `Unknown filter '${name}'.`,
        });
      }
    }

    if (row.order_by) void query.orderBy(row.order_by);

    const found = await query.limit(MAX_ROWS + 1);
    const truncated = found.length > MAX_ROWS;
    const rows = found.slice(0, MAX_ROWS).map((r) => {
      const out: Record<string, PrintCell> = {};

      for (const c of columns) {
        out[c.key] = cellOf(r[c.key], c.type);
      }

      return out;
    });

    return { columns, rows, filters, truncated };
  }

  private assertFilterValue(f: CustomFilterDto, value: string): void {
    const bad = (message: string): BadRequestException =>
      new BadRequestException({
        code: 'INVALID_FILTER',
        filter: f.name,
        message,
      });

    switch (f.type) {
      case 'uuid':
        if (!UUID_RE.test(value)) throw bad(`${f.name} must be a UUID.`);
        break;
      case 'date':
        if (!DATE_RE.test(value)) throw bad(`${f.name} must be YYYY-MM-DD.`);
        break;
      case 'number':
        if (!/^-?\d+(\.\d+)?$/.test(value))
          throw bad(`${f.name} must be a number.`);
        break;
      case 'boolean':
        if (value !== 'true' && value !== 'false')
          throw bad(`${f.name} must be true or false.`);
        break;
      case 'enum':
        if (!(f.values ?? []).includes(value))
          throw bad(
            `${f.name} must be one of: ${(f.values ?? []).join(', ')}.`,
          );
        break;
      default:
        break;
    }
  }

  private applyFilter(
    query: Knex.QueryBuilder,
    f: CustomFilterDto,
    value: string,
  ): void {
    const typed: string | number | boolean =
      f.type === 'number'
        ? Number(value)
        : f.type === 'boolean'
          ? value === 'true'
          : value;

    switch (f.op) {
      case 'gte':
        void query.where(f.column, '>=', typed);
        break;
      case 'lte':
        void query.where(f.column, '<=', typed);
        break;
      case 'like':
        void query.whereRaw('?? ILIKE ?', [
          f.column,
          `%${value.replace(/[\\%_]/g, (m) => `\\${m}`)}%`,
        ]);
        break;
      case 'in':
        void query.whereIn(
          f.column,
          value
            .split(',')
            .map((v) => v.trim())
            .filter((v) => v !== ''),
        );
        break;
      default:
        void query.where(f.column, typed);
    }
  }

  /* dry run: validate the definition, then run it with the given params (first rows only) */
  async preview(
    dto: CustomReportDto,
    params: Record<string, unknown>,
    user: AuthenticatedUserContext,
  ): Promise<CustomPreview> {
    await this.validateDefinition(dto);

    const now = new Date();
    const row: CustomReportRow = {
      id: '00000000-0000-0000-0000-000000000000',
      code: dto.code,
      group_key: dto.group_key,
      module: dto.module ?? 'custom',
      title: dto.title,
      title_ar: dto.title_ar,
      description: dto.description ?? null,
      description_ar: dto.description_ar ?? null,
      permission: dto.permission,
      scope: dto.scope ?? 'any',
      source_type: dto.source_type,
      source_key: dto.source_key,
      columns: dto.columns ?? [],
      filters: dto.filters ?? [],
      totals: dto.totals ?? [],
      date_column: dto.date_column ?? null,
      branch_column: dto.branch_column ?? null,
      order_by: dto.order_by ?? null,
      orientation: dto.orientation ?? null,
      sort_order: dto.sort_order ?? 100,
      is_active: true,
      source_note: dto.source_note ?? null,
      created_by: null,
      created_at: now,
      updated_by: null,
      updated_at: null,
    };
    const { doc } = await this.runDocument(row, params, 'ar', undefined, user);

    return {
      columns: doc.columns,
      rows: doc.rows.slice(0, 20),
      truncated: doc.rows.length > 20 || doc.note !== null,
    };
  }
}
