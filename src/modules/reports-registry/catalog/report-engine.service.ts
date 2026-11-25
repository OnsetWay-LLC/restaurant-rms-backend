import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { DatabaseService } from '../../../database/database.service';
import { DATA_ENTITY_MAP } from '../../system-tools/data-io/data-entities';
import { ExportService } from '../../system-tools/export/export.service';
import { EXPORTERS } from '../../system-tools/export/exporters';
import { CertifiedReportsService } from '../certified-reports.service';
import type { CertificationStamp } from '../certified-reports.service';
import type {
  PrintBranding,
  PrintCell,
  PrintColumn,
  PrintDocument,
} from '../print/report-print.types';
import {
  documentFromExport,
  hashDocument,
  ReportPrintService,
} from '../print/report-print.service';
import type { PrintedFile } from '../print/report-print.service';
import type { PrintDocumentDto, RunReportDto } from '../dto/report-engine.dto';

import { BUILDERS } from './report-builders';
import type { ReportDataset, ReportParams } from './report-builders';
import {
  BUILDER_REPORTS,
  COMMON_FILTER_DEFS,
  ENDPOINT_REPORTS,
  exportGroup,
} from './report-definitions';
import type {
  ReportDefinition,
  ReportGroup,
  ReportParamDef,
} from './report-definitions';

const APP = 'app';
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 366;
const DEFAULT_SYNC_DAYS = 62;
const MAX_STORED_ROWS = 20000;
const RESULT_TTL_MS = 7 * 24 * 3600 * 1000;
const TICK_MS = 15 * 1000;
const TIMEOUT_MS = 30 * 60 * 1000;

export interface RunRow {
  id: string;
  report_code: string;
  params: Record<string, unknown>;
  execution_mode: 'sync' | 'async';
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  progress_pct: number;
  requested_by: string | null;
  requested_by_name: string | null;
  branch_scope: DataScope | null;
  requested_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  duration_ms: number | null;
  row_count: number | null;
  result: StoredResult | null;
  error_code: string | null;
  error_message: string | null;
  expires_at: Date | null;
}

export interface StoredResult {
  title: string;
  description: string | null;
  lang: 'ar' | 'en';
  columns: PrintColumn[];
  rows: Record<string, PrintCell>[];
  totals: Record<string, PrintCell> | null;
  note: string | null;
  filters: { label: string; value: string }[];
  truncated: boolean;
  branch_id: string | null;
}

export interface CatalogItem {
  code: string;
  group: ReportGroup;
  module: string;
  title: string;
  title_ar: string;
  description: string;
  description_ar: string;
  permission: string;
  kind: 'builder' | 'export' | 'endpoint';
  runnable: boolean;
  printable: boolean;
  is_mandatory: boolean;
  supports_comparison: boolean;
  execution: 'sync' | 'auto' | 'external';
  common_filters: string[];
  params: ReportParamDef[];
  run_url: string | null;
  endpoint: string | null;
  export_url: string | null;
}

type PublicRun = Omit<RunRow, 'result' | 'branch_scope'>;

function publicRun(row: RunRow): PublicRun {
  const { result: _r, branch_scope: _b, ...rest } = row;

  void _r;
  void _b;

  return rest;
}

function invalid(filter: string, message: string): BadRequestException {
  return new BadRequestException({ code: 'INVALID_FILTER', filter, message });
}

function daysBetween(from: string, to: string): number {
  return (
    Math.round(
      (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
        86400000,
    ) + 1
  );
}

function exportDefinitions(): ReportDefinition[] {
  return EXPORTERS.filter((e) => !DATA_ENTITY_MAP.has(e.key)).map((e) => ({
    code: `export.${e.key}`,
    group: exportGroup(e.module),
    module: e.module,
    title: e.title,
    title_ar: e.title_ar,
    description: e.title,
    description_ar: e.title_ar,
    permission: e.permission,
    scope: 'any' as const,
    common: [],
    params: e.filters.map((f) => ({
      name: f.name,
      type: 'string' as const,
      required: f.required,
      description: f.description,
      description_ar: f.description,
    })),
    source: { kind: 'export' as const, key: e.key },
  }));
}

export const ALL_DEFINITIONS = (): ReportDefinition[] => [
  ...BUILDER_REPORTS,
  ...exportDefinitions(),
  ...ENDPOINT_REPORTS,
];

@Injectable()
export class ReportEngineService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(ReportEngineService.name);
  private readonly guard: PermissionGuard;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    reflector: Reflector,
    private readonly moduleRef: ModuleRef,
    private readonly databaseService: DatabaseService,
    private readonly printer: ReportPrintService,
    private readonly certified: CertifiedReportsService,
  ) {
    this.guard = new PermissionGuard(reflector);
  }

  private db() {
    return this.databaseService.getConnection();
  }

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);

    this.timer = null;
  }

  /* --------------------------- permissions --------------------------- */

  private scopeOf(
    user: AuthenticatedUserContext,
    def: ReportDefinition,
  ): DataScope | null {
    try {
      return this.guard.resolveDataScope(
        user.authorization.assignments,
        def.permission,
      );
    } catch {
      return null;
    }
  }

  holds(user: AuthenticatedUserContext, code: string): boolean {
    try {
      this.guard.resolveDataScope(user.authorization.assignments, code);

      return true;
    } catch {
      return false;
    }
  }

  private definition(code: string): ReportDefinition {
    const found = ALL_DEFINITIONS().find((d) => d.code === code);

    if (!found) {
      throw new NotFoundException({
        code: 'REPORT_NOT_FOUND',
        message: `There is no report '${code}'.`,
      });
    }

    return found;
  }

  private requireScope(
    user: AuthenticatedUserContext,
    def: ReportDefinition,
  ): DataScope {
    const scope = this.scopeOf(user, def);

    if (!scope) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'PERMISSION_DENIED',
        message: `Permission '${def.permission}' is required.`,
        required_permission: def.permission,
      });
    }

    return scope;
  }

  /* ------------------------------ catalog ---------------------------- */

  private toItem(def: ReportDefinition): CatalogItem {
    const kind = def.source.kind;
    const params: ReportParamDef[] = [
      ...def.common.flatMap((c) => COMMON_FILTER_DEFS[c]),
      ...def.params,
    ];

    return {
      code: def.code,
      group: def.group,
      module: def.module,
      title: def.title,
      title_ar: def.title_ar,
      description: def.description,
      description_ar: def.description_ar,
      permission: def.permission,
      kind,
      runnable: kind !== 'endpoint',
      printable: true,
      is_mandatory: def.is_mandatory === true,
      supports_comparison: def.supports_comparison === true,
      execution:
        kind === 'endpoint' ? 'external' : def.max_sync_days ? 'auto' : 'sync',
      common_filters: def.common,
      params,
      run_url: kind === 'endpoint' ? null : `/api/v1/reports/${def.code}/runs`,
      endpoint:
        def.source.kind === 'endpoint' ? `/api/v1${def.source.path}` : null,
      export_url:
        def.source.kind === 'export'
          ? `/api/v1/exports/${def.source.key}`
          : null,
    };
  }

  /* FR-RPT-009 / 019 / 020: only what the caller may open, grouped, searchable */
  catalog(
    user: AuthenticatedUserContext,
    query: { search?: string; group?: string; module?: string },
  ): {
    common_filters: Record<string, ReportParamDef[]>;
    groups: { group: ReportGroup; reports: CatalogItem[] }[];
    total: number;
  } {
    const needle = query.search?.trim().toLowerCase();
    const items = ALL_DEFINITIONS()
      .filter((d) => this.scopeOf(user, d) !== null)
      .filter((d) => (query.group ? d.group === query.group : true))
      .filter((d) => (query.module ? d.module === query.module : true))
      .filter((d) =>
        needle
          ? [d.title, d.title_ar, d.description, d.description_ar, d.code].some(
              (t) => t.toLowerCase().includes(needle),
            )
          : true,
      )
      .map((d) => this.toItem(d));
    const groups = new Map<ReportGroup, CatalogItem[]>();

    for (const item of items) {
      groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
    }

    return {
      common_filters: COMMON_FILTER_DEFS,
      groups: [...groups.entries()].map(([group, reports]) => ({
        group,
        reports,
      })),
      total: items.length,
    };
  }

  presets(timezone: string): {
    code: string;
    label: string;
    label_ar: string;
    date_from: string;
    date_to: string;
  }[] {
    const fmt = (d: Date): string =>
      new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(d);
    const today = new Date(`${fmt(new Date())}T00:00:00Z`);
    const day = (offset: number): Date =>
      new Date(today.getTime() + offset * 86400000);
    const iso = (d: Date): string => d.toISOString().slice(0, 10);
    const weekStart = day(-((today.getUTCDay() + 1) % 7));
    const monthStart = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1),
    );
    const lastMonthStart = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1),
    );
    const lastMonthEnd = new Date(monthStart.getTime() - 86400000);

    return [
      {
        code: 'today',
        label: 'Today',
        label_ar: 'اليوم',
        date_from: iso(today),
        date_to: iso(today),
      },
      {
        code: 'yesterday',
        label: 'Yesterday',
        label_ar: 'أمس',
        date_from: iso(day(-1)),
        date_to: iso(day(-1)),
      },
      {
        code: 'this_week',
        label: 'This week',
        label_ar: 'هذا الأسبوع',
        date_from: iso(weekStart),
        date_to: iso(today),
      },
      {
        code: 'this_month',
        label: 'This month',
        label_ar: 'هذا الشهر',
        date_from: iso(monthStart),
        date_to: iso(today),
      },
      {
        code: 'last_month',
        label: 'Last month',
        label_ar: 'الشهر الماضي',
        date_from: iso(lastMonthStart),
        date_to: iso(lastMonthEnd),
      },
    ];
  }

  async timezone(): Promise<string> {
    const row = await this.db()('restaurant_profile')
      .withSchema(APP)
      .select<{ timezone: string }[]>('timezone')
      .orderBy('created_at')
      .first();

    return row?.timezone ?? 'Asia/Amman';
  }

  /* ---------------------------- parameters --------------------------- */

  private async validate(
    def: ReportDefinition,
    raw: Record<string, unknown>,
  ): Promise<ReportParams & Record<string, string | number | undefined>> {
    const defs = new Map<string, ReportParamDef>();

    for (const p of [
      ...def.common.flatMap((c) => COMMON_FILTER_DEFS[c]),
      ...def.params,
    ]) {
      defs.set(p.name, p);
    }

    for (const key of Object.keys(raw)) {
      if (!defs.has(key))
        throw invalid(key, `'${key}' is not a filter of ${def.code}.`);
    }

    const out: Record<string, string | number | undefined> = {};

    for (const [name, p] of defs) {
      const value = raw[name];

      if (value === undefined || value === null || value === '') {
        if (p.required) throw invalid(name, `${name} is required.`);
        continue;
      }

      const text =
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean'
          ? String(value)
          : '';

      switch (p.type) {
        case 'date':
          if (
            !DATE_RE.test(text) ||
            Number.isNaN(Date.parse(`${text}T00:00:00Z`))
          )
            throw invalid(name, `${name} must be YYYY-MM-DD.`);
          out[name] = text;
          break;
        case 'uuid':
          if (!UUID_RE.test(text))
            throw invalid(name, `${name} must be a UUID.`);
          out[name] = text;
          break;
        case 'enum':
          if (!(p.values ?? []).includes(text))
            throw invalid(
              name,
              `${name} must be one of: ${(p.values ?? []).join(', ')}.`,
            );
          out[name] = text;
          break;
        case 'int':
          if (!/^\d{1,6}$/.test(text))
            throw invalid(name, `${name} must be a whole number.`);
          out[name] = Number(text);
          break;
        default:
          out[name] = text.slice(0, 200);
      }
    }

    if (def.common.includes('as_of') && !out.as_of) {
      out.as_of = new Intl.DateTimeFormat('en-CA', {
        timeZone: await this.timezone(),
      }).format(new Date());
    }

    if (def.common.includes('date_range')) {
      const from = String(out.date_from);
      const to = String(out.date_to);

      if (from > to)
        throw new BadRequestException({
          code: 'INVALID_RANGE',
          message: 'date_from is after date_to.',
        });

      if (daysBetween(from, to) > MAX_RANGE_DAYS) {
        throw new BadRequestException({
          code: 'RANGE_TOO_LARGE',
          message: `The period may be at most ${String(MAX_RANGE_DAYS)} days.`,
        });
      }
    }

    return out;
  }

  /* -------------------------------- run ------------------------------ */

  async run(
    code: string,
    dto: RunReportDto,
    user: AuthenticatedUserContext,
  ): Promise<{ http: 200 | 202; body: Record<string, unknown> }> {
    const def = this.definition(code);

    if (def.source.kind === 'endpoint') {
      throw new UnprocessableEntityException({
        code: 'REPORT_NOT_RUNNABLE',
        message: 'This report is served by its own endpoint.',
        endpoint: `/api/v1${def.source.path}`,
      });
    }

    const scope = this.requireScope(user, def);
    const params = await this.validate(def, dto.params ?? {});
    const lang = dto.lang ?? 'ar';
    const days = def.common.includes('date_range')
      ? daysBetween(String(params.date_from), String(params.date_to))
      : 1;
    const wantAsync =
      def.source.kind === 'builder' &&
      (dto.mode === 'async' ||
        ((dto.mode ?? 'auto') === 'auto' &&
          days > (def.max_sync_days ?? DEFAULT_SYNC_DAYS)));
    const stored = { ...params, lang };
    const [row] = await this.db()('rpt_report_runs')
      .withSchema(APP)
      .insert({
        report_code: code,
        params: JSON.stringify(stored),
        execution_mode: wantAsync ? 'async' : 'sync',
        status: 'queued',
        requested_by: user.claims.sub,
        requested_by_name: user.user.full_name,
        branch_scope: JSON.stringify(scope),
        expires_at: new Date(Date.now() + RESULT_TTL_MS),
      })
      .returning<RunRow[]>('*');

    if (wantAsync) {
      setImmediate(() => {
        void this.execute(row.id, null);
      });

      return {
        http: 202,
        body: {
          run_id: row.id,
          status: 'queued',
          execution_mode: 'async',
          poll_url: `/api/v1/reports/runs/${row.id}`,
        },
      };
    }

    const done = await this.execute(row.id, user);

    if (done.status === 'failed') {
      throw new UnprocessableEntityException({
        code: done.error_code ?? 'REPORT_FAILED',
        message: done.error_message ?? 'The report failed.',
        run_id: done.id,
      });
    }

    return {
      http: 200,
      body: {
        run_id: done.id,
        status: done.status,
        execution_mode: 'sync',
        ...(done.result ?? {}),
      },
    };
  }

  /* runs one logged run; `user` is only available for sync export runs */
  async execute(
    id: string,
    user: AuthenticatedUserContext | null,
  ): Promise<RunRow> {
    const started = Date.now();
    const current = await this.loadRun(id);

    if (current.status !== 'queued') return current;

    await this.db()('rpt_report_runs')
      .withSchema(APP)
      .where({ id })
      .update({ status: 'running', started_at: new Date(), progress_pct: 10 });

    try {
      const def = this.definition(current.report_code);
      const stored = current.params as Record<
        string,
        string | number | undefined
      >;
      const lang = stored.lang === 'en' ? 'en' : 'ar';
      let result: StoredResult;

      if (def.source.kind === 'builder') {
        const scope = current.branch_scope ?? {
          all_branches: false,
          branch_ids: [],
          excluded_branch_ids: [],
        };
        const dataset: ReportDataset = await BUILDERS[def.source.builder]({
          db: this.db(),
          params: stored,
          scope,
          lang,
          timezone: await this.timezone(),
        });

        result = await this.pack(
          def,
          dataset.columns,
          dataset.rows,
          dataset.totals,
          dataset.note,
          stored,
          lang,
          false,
        );
      } else if (def.source.kind === 'export' && user) {
        const exportService = this.moduleRef.get(ExportService, {
          strict: false,
        });
        const filters: Record<string, string> = {};

        for (const [k, v] of Object.entries(stored)) {
          if (k !== 'lang' && v !== undefined) filters[k] = String(v);
        }

        const part = await exportService.collectExport(
          def.source.key,
          filters,
          user,
        );
        const doc = documentFromExport(part, lang, undefined);

        result = await this.pack(
          def,
          doc.columns,
          doc.rows,
          doc.totals ?? null,
          doc.note ?? null,
          filters,
          lang,
          part.truncated,
        );
      } else {
        throw new UnprocessableEntityException({
          code: 'REPORT_NOT_RUNNABLE',
          message: 'This run cannot be executed here.',
        });
      }

      const rows = result.rows.length;

      await this.db()('rpt_report_runs')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'completed',
          progress_pct: 100,
          finished_at: new Date(),
          duration_ms: Date.now() - started,
          row_count: rows,
          result: JSON.stringify(result),
        });
    } catch (error) {
      const message =
        error instanceof UnprocessableEntityException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
          ? JSON.stringify(error.getResponse()).slice(0, 500)
          : error instanceof Error
            ? error.message.slice(0, 500)
            : 'Unexpected error.';

      this.logger.warn(`Report run ${id} failed: ${message}`);
      await this.db()('rpt_report_runs')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'failed',
          finished_at: new Date(),
          duration_ms: Date.now() - started,
          error_code: 'REPORT_FAILED',
          error_message: message,
        });
    }

    return this.loadRun(id);
  }

  private async pack(
    def: ReportDefinition,
    columns: PrintColumn[],
    rows: Record<string, PrintCell>[],
    totals: Record<string, PrintCell> | null,
    note: string | null,
    params: Record<string, string | number | undefined>,
    lang: 'ar' | 'en',
    truncatedSource: boolean,
  ): Promise<StoredResult> {
    const filters: { label: string; value: string }[] = [];
    const defs = new Map<string, ReportParamDef>();

    for (const p of [
      ...def.common.flatMap((c) => COMMON_FILTER_DEFS[c]),
      ...def.params,
    ])
      defs.set(p.name, p);

    for (const [name, value] of Object.entries(params)) {
      const p = defs.get(name);

      if (!p || value === undefined) continue;

      let shown = String(value);

      if (name === 'branch_id') {
        const b = await this.db()('branches')
          .withSchema(APP)
          .where({ id: shown })
          .select<{ name: string }[]>('name')
          .first();

        shown = b?.name ?? shown;
      }

      filters.push({
        label: lang === 'ar' ? p.description_ar : p.name,
        value: shown,
      });
    }

    return {
      title: lang === 'ar' ? def.title_ar : def.title,
      description: lang === 'ar' ? def.description_ar : def.description,
      lang,
      columns,
      rows: rows.slice(0, MAX_STORED_ROWS),
      totals,
      note,
      filters,
      truncated: truncatedSource || rows.length > MAX_STORED_ROWS,
      branch_id: typeof params.branch_id === 'string' ? params.branch_id : null,
    };
  }

  /* ---------------------------- run access --------------------------- */

  private async loadRun(id: string): Promise<RunRow> {
    const row = await this.db()('rpt_report_runs')
      .withSchema(APP)
      .where({ id })
      .select<RunRow[]>('*')
      .first();

    if (!row)
      throw new NotFoundException({
        code: 'RUN_NOT_FOUND',
        message: 'Report run was not found.',
      });

    return row;
  }

  private async ownRun(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<RunRow> {
    const row = await this.loadRun(id);

    if (row.requested_by !== user.claims.sub) {
      throw new NotFoundException({
        code: 'RUN_NOT_FOUND',
        message: 'Report run was not found.',
      });
    }

    return row;
  }

  async getRun(id: string, user: AuthenticatedUserContext): Promise<PublicRun> {
    return publicRun(await this.ownRun(id, user));
  }

  async runResult(
    id: string,
    user: AuthenticatedUserContext,
    page: number,
    limit: number,
  ): Promise<Record<string, unknown>> {
    const row = await this.ownRun(id, user);

    if (row.status !== 'completed' || !row.result) {
      throw new UnprocessableEntityException({
        code: 'RUN_NOT_READY',
        message: `The run is '${row.status}'.`,
        status: row.status,
      });
    }

    const { rows, ...rest } = row.result;

    return {
      run_id: id,
      ...rest,
      total_rows: rows.length,
      page,
      limit,
      rows: rows.slice((page - 1) * limit, page * limit),
    };
  }

  async listRuns(
    user: AuthenticatedUserContext,
    query: {
      page: number;
      limit: number;
      report_code?: string;
      status?: string;
    },
  ): Promise<{
    items: PublicRun[];
    total: number;
    page: number;
    limit: number;
  }> {
    const build = () => {
      const q = this.db()('rpt_report_runs')
        .withSchema(APP)
        .where({ requested_by: user.claims.sub });

      if (query.report_code) void q.where({ report_code: query.report_code });
      if (query.status) void q.where({ status: query.status });

      return q;
    };
    const [items, count] = await Promise.all([
      build()
        .select<RunRow[]>('*')
        .orderBy('requested_at', 'desc')
        .limit(query.limit)
        .offset((query.page - 1) * query.limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return {
      items: items.map(publicRun),
      total: Number(count?.count ?? 0),
      page: query.page,
      limit: query.limit,
    };
  }

  async cancelRun(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<PublicRun> {
    const row = await this.ownRun(id, user);

    if (row.status !== 'queued') {
      throw new UnprocessableEntityException({
        code: 'RUN_NOT_CANCELLABLE',
        message: `The run is '${row.status}'.`,
      });
    }

    await this.db()('rpt_report_runs')
      .withSchema(APP)
      .where({ id, status: 'queued' })
      .update({ status: 'cancelled', finished_at: new Date() });

    return publicRun(await this.loadRun(id));
  }

  /* ------------------------------ printing --------------------------- */

  private docFromStored(
    result: StoredResult,
    orientation: 'portrait' | 'landscape' | undefined,
  ): PrintDocument {
    return {
      title: result.title,
      description: result.description,
      filters: result.filters,
      columns: result.columns,
      rows: result.rows,
      totals: result.totals,
      note: result.note
        ? result.truncated
          ? `${result.note} ${result.lang === 'ar' ? '(النتيجة مقتطعة)' : '(result truncated)'}`
          : result.note
        : result.truncated
          ? result.lang === 'ar'
            ? 'النتيجة مقتطعة عند الحد الأقصى للصفوف.'
            : 'Result truncated at the row limit.'
          : null,
      lang: result.lang,
      orientation:
        orientation ?? (result.columns.length > 6 ? 'landscape' : 'portrait'),
    };
  }

  async printRun(
    id: string,
    user: AuthenticatedUserContext,
    options: { autoprint?: boolean; orientation?: 'portrait' | 'landscape' },
  ): Promise<PrintedFile> {
    const row = await this.ownRun(id, user);

    if (row.status !== 'completed' || !row.result) {
      throw new UnprocessableEntityException({
        code: 'RUN_NOT_READY',
        message: `The run is '${row.status}'.`,
        status: row.status,
      });
    }

    return this.printer.render(
      this.docFromStored(row.result, options.orientation),
      user,
      {
        kind: 'report_run',
        reportCode: row.report_code,
        branchId: row.result.branch_id,
        params: row.params,
        runId: row.id,
        autoprint: options.autoprint,
      },
    );
  }

  /* run (sync) and print in one call */
  async printReport(
    code: string,
    dto: RunReportDto,
    user: AuthenticatedUserContext,
  ): Promise<PrintedFile> {
    const def = this.definition(code);

    if (def.source.kind === 'endpoint') {
      throw new UnprocessableEntityException({
        code: 'REPORT_NOT_RUNNABLE',
        message:
          'Fetch the data from its endpoint and print it with POST /reports/print.',
        endpoint: `/api/v1${def.source.path}`,
      });
    }

    const ran = await this.run(code, { ...dto, mode: 'sync' }, user);
    const runId = String(ran.body.run_id);

    return this.printRun(runId, user, {
      autoprint: dto.autoprint,
      orientation: dto.orientation,
    });
  }

  /* any list: the frontend sends what it shows */
  printAdhoc(
    dto: PrintDocumentDto,
    user: AuthenticatedUserContext,
  ): Promise<PrintedFile> {
    const doc: PrintDocument = {
      title: dto.title,
      description: dto.description,
      filters: dto.filters,
      columns: dto.columns,
      rows: dto.rows,
      totals: dto.totals ?? null,
      totals_label: dto.totals_label,
      note: dto.note,
      lang: dto.lang ?? 'ar',
      orientation:
        dto.orientation ?? (dto.columns.length > 6 ? 'landscape' : 'portrait'),
    };

    return this.printer.render(doc, user, {
      kind: 'adhoc',
      reportCode: dto.report_code ?? null,
      branchId: dto.branch_id ?? null,
      params: { title: dto.title },
      autoprint: dto.autoprint,
    });
  }

  /* a system-tools export as a letterhead report, optionally certified (stamp + registry) */
  async printExport(
    key: string,
    raw: Record<string, string | string[] | undefined>,
    options: {
      lang?: 'ar' | 'en';
      autoprint?: boolean;
      orientation?: 'portrait' | 'landscape';
      certify?: boolean;
      branch_id?: string;
    },
    user: AuthenticatedUserContext,
    ip: string | null,
  ): Promise<{ file: PrintedFile; stamp: CertificationStamp | null }> {
    const exportService = this.moduleRef.get(ExportService, { strict: false });
    const lang = options.lang ?? 'ar';
    const part = await exportService.collectExport(key, raw, user);
    const doc = documentFromExport(
      part,
      lang,
      options.orientation ??
        (part.tables[0] && part.tables[0].columns.length > 6
          ? 'landscape'
          : 'portrait'),
    );
    let stamp: CertificationStamp | null = null;

    if (options.certify) {
      if (!this.holds(user, 'report.certified.issue')) {
        throw new ForbiddenException({
          statusCode: 403,
          code: 'CERTIFY_FORBIDDEN',
          message: 'You may not issue certified reports.',
        });
      }

      if (!this.certified.isCertifiable(key)) {
        throw new UnprocessableEntityException({
          code: 'REPORT_NOT_CERTIFIABLE',
          message: `'${key}' cannot be certified.`,
        });
      }

      stamp = await this.certified.issue({
        report_key: key,
        title: part.title,
        title_ar: part.title_ar,
        format: 'pdf',
        params: { ...part.filters, lang },
        branch_id:
          options.branch_id ??
          (UUID_RE.test(part.filters.branch_id ?? '')
            ? part.filters.branch_id
            : null),
        content_sha256: hashDocument(doc),
        row_count: doc.rows.length,
        user: { id: user.claims.sub, name: user.user.full_name },
        ip,
      });
      doc.stamp = stamp;
    }

    const file = await this.printer.render(doc, user, {
      kind: 'export_print',
      reportCode: `export.${key}`,
      branchId: UUID_RE.test(part.filters.branch_id ?? '')
        ? (part.filters.branch_id ?? null)
        : null,
      params: part.filters,
      issuedReportId: null,
      autoprint: options.autoprint,
    });

    return { file, stamp };
  }

  /* ------------------------------ branding --------------------------- */

  brandingPreview(branding: PrintBranding): PrintBranding {
    return branding;
  }

  /* ------------------------------- jobs ------------------------------ */

  async tick(): Promise<void> {
    try {
      const queued = await this.db()('rpt_report_runs')
        .withSchema(APP)
        .where({ status: 'queued', execution_mode: 'async' })
        .andWhere('requested_at', '<', new Date(Date.now() - 20000))
        .select<{ id: string }[]>('id')
        .limit(3);

      for (const run of queued) await this.execute(run.id, null);

      await this.db()('rpt_report_runs')
        .withSchema(APP)
        .where({ status: 'running' })
        .andWhere('started_at', '<', new Date(Date.now() - TIMEOUT_MS))
        .update({
          status: 'failed',
          error_code: 'TIMEOUT',
          error_message: 'The run exceeded 30 minutes.',
          finished_at: new Date(),
        });
      await this.db()('rpt_report_runs')
        .withSchema(APP)
        .where('expires_at', '<', new Date())
        .whereNotNull('result')
        .update({ result: null });
    } catch (error) {
      this.logger.warn(
        `Report job tick skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
