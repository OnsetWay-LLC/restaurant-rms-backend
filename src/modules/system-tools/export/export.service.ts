import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import { ModuleRef, Reflector } from '@nestjs/core';
import type { Type } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { ValidationError } from 'class-validator';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { DatabaseService } from '../../../database/database.service';
import { CertifiedReportsService } from '../../reports-registry/certified-reports.service';
import type { CertificationStamp } from '../../reports-registry/certified-reports.service';
import { SysAuditService } from '../audit/sys-audit.service';
import { buildCsv } from '../common/csv-writer';
import type { CsvValue } from '../common/csv-writer';
import { getPath, unwrapItems } from '../common/rows';
import type { Row } from '../common/rows';
import { CSV_CONTENT_TYPE, XLSX_CONTENT_TYPE } from '../common/send-file';
import { buildXlsx } from '../common/xlsx-writer';
import type { XlsxCellValue, XlsxSheet } from '../common/xlsx-writer';

import type {
  ExportColumn,
  ExportContext,
  ExporterDef,
  ExportFormat,
  ExportLookup,
  ExportResult,
  ExportSheet,
  PagedRows,
  PageQuery,
} from './export.types';
import { EXPORTERS } from './exporters';
import { REPORT_FOOTER_TEXT } from '../../reports-registry/print/report-html.renderer';

/* query keys that belong to the export itself, never to the list filters */
const RESERVED = new Set(['format', 'lang', 'filename', 'certify']);

export interface ExportFile {
  filename: string;
  contentType: string;
  data: Buffer;
  rows: number;
  truncated: boolean;
  format: ExportFormat;
  /* W5: certification stamp headers (certify=true) */
  extraHeaders?: Record<string, string>;
}

export interface ExportCatalogItem {
  key: string;
  title: string;
  title_ar: string;
  module: string;
  permission: string;
  formats: ExportFormat[];
  filters: ExporterDef['filters'];
  url: string;
}

/* R1_RPT_DIO: one exporter run with the cell values already resolved */
export interface CollectedExportTable {
  name: string;
  name_ar: string | null;
  columns: ExportColumn[];
  rows: XlsxCellValue[][];
}

export interface CollectedExport {
  key: string;
  title: string;
  title_ar: string;
  module: string;
  permission: string;
  filters: Record<string, string>;
  truncated: boolean;
  tables: CollectedExportTable[];
}

interface LookupRow {
  id: string;
  code: string;
  name: string | null;
}

const LOOKUP_TABLES: Record<ExportLookup, string> = {
  branch: 'branches',
  warehouse: 'warehouses',
  uom: 'uom_units',
};

function flattenErrors(errors: ValidationError[]): string[] {
  const out: string[] = [];

  for (const error of errors) {
    for (const message of Object.values(error.constraints ?? {})) {
      out.push(message);
    }

    out.push(...flattenErrors(error.children ?? []));
  }

  return out;
}

function stamp(now: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');

  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

function primitive(value: unknown): XlsxCellValue {
  if (value === null || value === undefined) {
    return null;
  }

  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value instanceof Date
  ) {
    return value;
  }

  if (typeof value === 'bigint') {
    return value.toString();
  }

  if (Array.isArray(value)) {
    const parts = value.map((entry: unknown) => {
      const cell = primitive(entry);

      return cell instanceof Date ? cell.toISOString() : String(cell ?? '');
    });

    return parts.join(', ');
  }

  return JSON.stringify(value);
}

@Injectable()
export class ExportService {
  private readonly guard: PermissionGuard;
  private readonly registry = new Map<string, ExporterDef>();
  private readonly maxRows: number;
  private readonly tzOffsetMinutes: number;

  constructor(
    reflector: Reflector,
    private readonly moduleRef: ModuleRef,
    private readonly databaseService: DatabaseService,
    private readonly audit: SysAuditService,
    config: ConfigService,
  ) {
    this.guard = new PermissionGuard(reflector);

    for (const exporter of EXPORTERS) {
      this.registry.set(exporter.key, exporter);
    }

    const rows = Number(config.get<string>('EXPORT_MAX_ROWS') ?? '50000');
    const offset = Number(
      config.get<string>('EXPORT_TZ_OFFSET_MINUTES') ?? '180',
    );

    this.maxRows = Number.isFinite(rows)
      ? Math.min(500000, Math.max(100, rows))
      : 50000;
    this.tzOffsetMinutes = Number.isFinite(offset) ? offset : 180;
  }

  /* ----------------------------- catalog ----------------------------- */

  catalog(user: AuthenticatedUserContext): ExportCatalogItem[] {
    return EXPORTERS.filter((exporter) =>
      this.canUse(user, exporter.permission),
    ).map((exporter) => ({
      key: exporter.key,
      title: exporter.title,
      title_ar: exporter.title_ar,
      module: exporter.module,
      permission: exporter.permission,
      formats: ['xlsx', 'csv'],
      filters: exporter.filters,
      url: `/api/v1/exports/${exporter.key}`,
    }));
  }

  private canUse(user: AuthenticatedUserContext, permission: string): boolean {
    try {
      this.guard.resolveDataScope(user.authorization.assignments, permission);

      return true;
    } catch {
      return false;
    }
  }

  /* ----------------------------- export ------------------------------ */

  async run(
    key: string,
    rawQuery: Record<string, string | string[] | undefined>,
    user: AuthenticatedUserContext,
    ip: string | null,
  ): Promise<ExportFile> {
    const exporter = this.registry.get(key);

    if (!exporter) {
      throw new NotFoundException({
        code: 'EXPORT_NOT_FOUND',
        message: `There is no export called '${key}'.`,
      });
    }

    const format = this.readFormat(rawQuery.format);
    const lang = this.first(rawQuery.lang) === 'ar' ? 'ar' : 'en';
    const certify = ['true', '1'].includes(
      (this.first(rawQuery.certify) ?? '').toLowerCase(),
    );
    const certifier = certify ? this.certifier(key, user) : null;
    const filters: Record<string, string> = {};

    for (const [name, value] of Object.entries(rawQuery)) {
      const single = this.first(value);

      if (!RESERVED.has(name) && single !== undefined && single !== '') {
        filters[name] = single;
      }
    }

    /* the same permission and branch scope as the list endpoint */
    const scope: DataScope = this.guard.resolveDataScope(
      user.authorization.assignments,
      exporter.permission,
    );

    const result = await exporter.load(filters, this.contextFor(user, scope));
    const branches = await this.lookupLabels(result.sheets);
    const total = result.sheets.reduce(
      (sum, sheet) => sum + sheet.rows.length,
      0,
    );
    const now = new Date();
    const base = `${exporter.key}-${stamp(now)}`;
    let seal: CertificationStamp | null = null;

    /* W5 (FR-RPT-015..018): register the report and stamp it */
    if (certifier) {
      seal = await certifier.issue({
        report_key: exporter.key,
        title: exporter.title,
        title_ar: exporter.title_ar,
        format,
        params: { ...filters, lang },
        branch_id: /^[0-9a-f-]{36}$/i.test(filters.branch_id ?? '')
          ? filters.branch_id
          : null,
        content_sha256: this.contentHash(exporter.key, filters, result),
        row_count: total,
        user: { id: user.claims.sub, name: user.user.full_name },
        ip,
      });
    }

    let data: Buffer;
    let contentType: string;

    if (format === 'csv') {
      const sheet = result.sheets[0];
      data = this.csvOf(sheet, lang, branches);
      contentType = CSV_CONTENT_TYPE;
    } else {
      data = buildXlsx(
        this.xlsxSheets(
          result,
          exporter,
          filters,
          user,
          now,
          lang,
          branches,
          seal,
        ),
        { rtl: lang === 'ar', tzOffsetMinutes: this.tzOffsetMinutes },
      );
      contentType = XLSX_CONTENT_TYPE;
    }

    await this.audit.record({
      actorUserId: user.claims.sub,
      action: 'export.download',
      entityType: 'export',
      entityId: exporter.key,
      details: {
        format,
        rows: total,
        truncated: result.truncated === true,
        filters,
        ...(seal ? { certified_serial: seal.serial_no } : {}),
      },
      ip,
    });

    return {
      filename: `${base}.${format}`,
      contentType,
      data,
      rows: total,
      truncated: result.truncated === true,
      format,
      ...(seal
        ? {
            extraHeaders: {
              'X-Report-Serial': seal.serial_no,
              'X-Report-Verify-Code': seal.verify_code,
              'X-Report-Verify-Url': seal.verify_url,
              'X-Report-Qr-Payload': seal.qr_payload,
              'X-Report-Sha256': seal.content_sha256,
            },
          }
        : {}),
    };
  }

  /* ------------------- R1_RPT_DIO: reuse by reports / data-io ----------- */

  /*
   * Runs an exporter with the SAME permission and branch-scope checks as
   * run(), but returns the resolved tables instead of a file, so the
   * report layer can print them (letterhead) and the data-io layer can
   * merge several entities into one workbook.
   */
  async collectExport(
    key: string,
    rawQuery: Record<string, string | string[] | undefined>,
    user: AuthenticatedUserContext,
  ): Promise<CollectedExport> {
    const exporter = this.registry.get(key);

    if (!exporter) {
      throw new NotFoundException({
        code: 'EXPORT_NOT_FOUND',
        message: `There is no export called '${key}'.`,
      });
    }

    const filters: Record<string, string> = {};

    for (const [name, value] of Object.entries(rawQuery)) {
      const single = this.first(value);

      if (!RESERVED.has(name) && single !== undefined && single !== '') {
        filters[name] = single;
      }
    }

    const scope: DataScope = this.guard.resolveDataScope(
      user.authorization.assignments,
      exporter.permission,
    );
    const result = await exporter.load(filters, this.contextFor(user, scope));
    const labels = await this.lookupLabels(result.sheets);

    return {
      key: exporter.key,
      title: exporter.title,
      title_ar: exporter.title_ar,
      module: exporter.module,
      permission: exporter.permission,
      filters,
      truncated: result.truncated === true,
      tables: result.sheets.map((sheet) => ({
        name: sheet.name,
        name_ar: sheet.name_ar ?? null,
        columns: sheet.columns,
        rows: sheet.rows.map((row) =>
          sheet.columns.map((column) => this.cell(row, column, labels)),
        ),
      })),
    };
  }

  /* the registry keys (data-io lists them with the generic entities) */
  exporterKeys(): string[] {
    return [...this.registry.keys()];
  }

  /*
   * One xlsx (every entity = its own sheets, plus an Info sheet) or one csv
   * (single entity). `watermark` is written on the Info sheet and as the
   * last row of every sheet (full exports).
   */
  buildCollected(
    parts: CollectedExport[],
    user: AuthenticatedUserContext,
    lang: 'ar' | 'en',
    format: ExportFormat,
    options: { watermark?: string | null; info?: [string, string][] } = {},
  ): { data: Buffer; contentType: string; rows: number; truncated: boolean } {
    const watermark = options.watermark ?? null;
    const total = parts.reduce(
      (sum, part) =>
        sum +
        part.tables.reduce((inner, table) => inner + table.rows.length, 0),
      0,
    );
    const truncated = parts.some((part) => part.truncated);

    if (format === 'csv') {
      const table = parts[0]?.tables[0];

      if (parts.length !== 1 || !table) {
        throw new BadRequestException({
          code: 'EXPORT_FORMAT_INVALID',
          message: 'csv supports exactly one entity; use xlsx for several.',
        });
      }

      const rows: CsvValue[][] = table.rows.map((row) => [...row]);

      if (watermark) {
        rows.push([watermark]);
      }

      return {
        data: buildCsv(
          table.columns.map((column) => this.headerOf(column, lang)),
          rows,
        ),
        contentType: CSV_CONTENT_TYPE,
        rows: total,
        truncated,
      };
    }

    const used = new Set<string>();
    const sheets: XlsxSheet[] = [];

    for (const part of parts) {
      part.tables.forEach((table, index) => {
        const label =
          lang === 'ar' && table.name_ar ? table.name_ar : table.name;
        let name = (parts.length > 1 ? part.key : label)
          .replace(/[\\/?*[\]:]/g, '-')
          .slice(0, 28);

        if (parts.length === 1 && index > 0) {
          name = label.replace(/[\\/?*[\]:]/g, '-').slice(0, 28);
        }

        let candidate = name;
        let counter = 2;

        while (used.has(candidate.toLowerCase())) {
          candidate = `${name.slice(0, 25)}-${String(counter)}`;
          counter += 1;
        }

        used.add(candidate.toLowerCase());

        const rows: XlsxCellValue[][] = table.rows.map((row) => [...row]);

        if (watermark) {
          rows.push([watermark]);
        }

        sheets.push({
          name: candidate,
          columns: table.columns.map((column) => ({
            header: this.headerOf(column, lang),
            type: column.type === 'boolean' ? undefined : column.type,
            width: column.width,
          })),
          rows,
        });
      });
    }

    const info: XlsxCellValue[][] = [
      [
        lang === 'ar' ? 'تاريخ الإنشاء' : 'Generated at',
        new Date().toISOString(),
      ],
      [lang === 'ar' ? 'بواسطة' : 'Generated by', user.user.full_name],
    ];

    if (watermark) {
      info.unshift([lang === 'ar' ? 'سري' : 'CONFIDENTIAL', watermark]);
    }

    for (const [label, value] of options.info ?? []) {
      info.push([label, value]);
    }

    for (const part of parts) {
      info.push([part.key, part.title]);

      for (const [name, value] of Object.entries(part.filters)) {
        info.push([`${part.key}.${name}`, value]);
      }
    }

    if (truncated) {
      info.push([
        lang === 'ar' ? 'تنبيه' : 'Warning',
        lang === 'ar'
          ? `الملف جزئي: تم الوصول إلى الحد الأقصى ${String(this.maxRows)} صف.`
          : `Partial file: the ${String(this.maxRows)} row limit was reached.`,
      ]);
    }

    info.push([
      lang === 'ar' ? 'تذييل' : 'Footer',
      `${REPORT_FOOTER_TEXT} — ${new Date().toISOString()}`,
    ]);

    sheets.push({
      name: lang === 'ar' ? 'معلومات' : 'Info',
      columns: [
        { header: lang === 'ar' ? 'البند' : 'Field', width: 26 },
        { header: lang === 'ar' ? 'القيمة' : 'Value', width: 60 },
      ],
      rows: info,
      autoFilter: false,
    });

    return {
      data: buildXlsx(sheets, {
        rtl: lang === 'ar',
        tzOffsetMinutes: this.tzOffsetMinutes,
      }),
      contentType: XLSX_CONTENT_TYPE,
      rows: total,
      truncated,
    };
  }

  /* ---------------------------- certification ------------------------- */

  private certifier(
    key: string,
    user: AuthenticatedUserContext,
  ): CertifiedReportsService {
    let service: CertifiedReportsService;

    try {
      service = this.moduleRef.get(CertifiedReportsService, { strict: false });
    } catch {
      throw new UnprocessableEntityException({
        code: 'CERTIFY_UNAVAILABLE',
        message: 'The certified reports registry is not installed.',
      });
    }

    if (!service.isCertifiable(key)) {
      throw new UnprocessableEntityException({
        code: 'REPORT_NOT_CERTIFIABLE',
        message: `'${key}' cannot be certified.`,
      });
    }

    if (!this.canUse(user, 'report.certified.issue')) {
      throw new ForbiddenException({
        code: 'CERTIFY_FORBIDDEN',
        message: 'You may not issue certified reports.',
      });
    }

    return service;
  }

  /* fingerprint of the figures (independent of the generation time) */
  private contentHash(
    key: string,
    filters: Record<string, string>,
    result: ExportResult,
  ): string {
    const canonical = JSON.stringify({
      key,
      filters,
      sheets: result.sheets.map((sheet) => ({
        name: sheet.name,
        columns: sheet.columns.map((column) => column.key),
        rows: sheet.rows.map((row) =>
          sheet.columns.map((column) => primitive(getPath(row, column.key))),
        ),
      })),
    });

    return createHash('sha256').update(canonical).digest('hex');
  }

  /* ------------------------------ helpers ---------------------------- */

  private first(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value;
  }

  private readFormat(value: string | string[] | undefined): ExportFormat {
    const format = (this.first(value) ?? 'xlsx').toLowerCase();

    if (format !== 'xlsx' && format !== 'csv') {
      throw new BadRequestException({
        code: 'EXPORT_FORMAT_INVALID',
        message: "format must be 'xlsx' or 'csv'.",
      });
    }

    return format;
  }

  private contextFor(
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): ExportContext {
    return {
      user,
      scope,
      get: <T>(token: Type<T>): T =>
        this.moduleRef.get(token, { strict: false }),
      query: (dto, raw, overrides) => this.buildQuery(dto, raw, overrides),
      pages: (dto, raw, limit, fetch) => this.collect(dto, raw, limit, fetch),
    };
  }

  private async buildQuery<Q extends object>(
    dto: Type<Q>,
    raw: Record<string, string>,
    overrides: Record<string, unknown> = {},
  ): Promise<Q> {
    const instance = plainToInstance(dto, { ...raw, ...overrides });
    const errors = await validate(instance, {
      whitelist: true,
      forbidUnknownValues: false,
    });

    if (errors.length > 0) {
      throw new BadRequestException({
        code: 'EXPORT_FILTER_INVALID',
        message: flattenErrors(errors).join('; ') || 'A filter is invalid.',
      });
    }

    return instance;
  }

  private async collect<Q extends PageQuery>(
    dto: Type<Q>,
    raw: Record<string, string>,
    limit: number,
    fetch: (query: Q) => Promise<unknown>,
  ): Promise<PagedRows> {
    const query = await this.buildQuery(dto, raw, { page: 1, limit });
    const rows: Row[] = [];
    let page = 1;
    let truncated = false;

    for (;;) {
      query.page = page;
      query.limit = limit;

      const result = unwrapItems(await fetch(query));

      rows.push(...result.items);

      if (rows.length >= this.maxRows) {
        truncated =
          rows.length > this.maxRows ||
          (result.total !== null && result.total > rows.length);
        break;
      }

      if (
        result.items.length < limit ||
        (result.total !== null && rows.length >= result.total)
      ) {
        break;
      }

      page += 1;
    }

    return { rows: rows.slice(0, this.maxRows), truncated };
  }

  /* one query per lookup kind that the sheets really use */
  private async lookupLabels(
    sheets: ExportSheet[],
  ): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const kinds = new Set<ExportLookup>();

    for (const sheet of sheets) {
      for (const column of sheet.columns) {
        if (column.lookup) {
          kinds.add(column.lookup);
        }
      }
    }

    for (const kind of kinds) {
      const rows = await this.databaseService
        .getConnection()(LOOKUP_TABLES[kind])
        .withSchema('app')
        .select<LookupRow[]>('id', 'code', 'name');

      for (const row of rows) {
        map.set(
          `${kind}:${row.id}`,
          kind === 'uom' || !row.name ? row.code : `${row.code} - ${row.name}`,
        );
      }
    }

    return map;
  }

  private cell(
    row: Row,
    column: ExportColumn,
    labels: Map<string, string>,
  ): XlsxCellValue {
    const value = getPath(row, column.key);

    if (column.lookup && typeof value === 'string') {
      return labels.get(`${column.lookup}:${value}`) ?? value;
    }

    return primitive(value);
  }

  private headerOf(column: ExportColumn, lang: 'ar' | 'en'): string {
    return lang === 'ar' ? column.header_ar : column.header;
  }

  private csvOf(
    sheet: ExportSheet,
    lang: 'ar' | 'en',
    branches: Map<string, string>,
  ): Buffer {
    const rows: CsvValue[][] = sheet.rows.map((row) =>
      sheet.columns.map((column) => this.cell(row, column, branches)),
    );

    return buildCsv(
      sheet.columns.map((column) => this.headerOf(column, lang)),
      rows,
    );
  }

  private xlsxSheets(
    result: ExportResult,
    exporter: ExporterDef,
    filters: Record<string, string>,
    user: AuthenticatedUserContext,
    now: Date,
    lang: 'ar' | 'en',
    branches: Map<string, string>,
    seal: CertificationStamp | null = null,
  ): XlsxSheet[] {
    const sheets: XlsxSheet[] = result.sheets.map((sheet) => ({
      name: lang === 'ar' && sheet.name_ar ? sheet.name_ar : sheet.name,
      columns: sheet.columns.map((column) => ({
        header: this.headerOf(column, lang),
        type: column.type === 'boolean' ? undefined : column.type,
        width: column.width,
      })),
      rows: sheet.rows.map((row) =>
        sheet.columns.map((column) => this.cell(row, column, branches)),
      ),
    }));

    const info: XlsxCellValue[][] = [
      [
        lang === 'ar' ? 'التقرير' : 'Report',
        lang === 'ar' ? exporter.title_ar : exporter.title,
      ],
      [lang === 'ar' ? 'تاريخ الإنشاء' : 'Generated at', now.toISOString()],
      [lang === 'ar' ? 'بواسطة' : 'Generated by', user.user.full_name],
    ];

    for (const [name, value] of Object.entries(filters)) {
      info.push([name, value]);
    }

    if (seal) {
      const head: XlsxCellValue[][] = [];
      const add = (label: string, value: string | null): void => {
        if (value) head.push([label, value]);
      };

      add(
        lang === 'ar' ? 'المنشأة' : 'Organization',
        (lang === 'ar' ? seal.header.org_name_ar : null) ??
          seal.header.org_name,
      );
      add(
        lang === 'ar' ? 'الاسم القانوني' : 'Legal name',
        seal.header.legal_name,
      );
      add(
        lang === 'ar' ? 'الرقم الضريبي' : 'Tax number',
        seal.header.tax_number,
      );
      add(lang === 'ar' ? 'العنوان' : 'Address', seal.header.address);
      add(lang === 'ar' ? 'الهاتف' : 'Phone', seal.header.phone);
      add(lang === 'ar' ? 'ملاحظة' : 'Note', seal.header.header_note);
      info.unshift(...head);

      info.push(
        [
          lang === 'ar' ? 'اعتماد' : 'Certification',
          lang === 'ar'
            ? seal.certification_phrase_ar
            : seal.certification_phrase,
        ],
        [lang === 'ar' ? 'الرقم التسلسلي' : 'Serial no.', seal.serial_no],
        [lang === 'ar' ? 'رمز التحقق' : 'Verification code', seal.verify_code],
        [lang === 'ar' ? 'رابط التحقق' : 'Verification URL', seal.verify_url],
        ['QR', seal.qr_payload],
        ['SHA-256', seal.content_sha256],
      );
      add(lang === 'ar' ? 'تذييل' : 'Footer', seal.footer_text);
    }

    if (result.truncated) {
      info.push([
        lang === 'ar' ? 'تنبيه' : 'Warning',
        lang === 'ar'
          ? `الملف جزئي: تم الوصول إلى الحد الأقصى ${this.maxRows} صف. ضيّق الفلاتر.`
          : `Partial file: the ${this.maxRows} row limit was reached. Narrow the filters.`,
      ]);
    }

    info.push([
      lang === 'ar' ? 'تذييل' : 'Footer',
      `${REPORT_FOOTER_TEXT} — ${now.toISOString()}`,
    ]);

    sheets.push({
      name: lang === 'ar' ? 'معلومات' : 'Info',
      columns: [
        { header: lang === 'ar' ? 'البند' : 'Field', width: 22 },
        { header: lang === 'ar' ? 'القيمة' : 'Value', width: 60 },
      ],
      rows: info,
      autoFilter: false,
    });

    return sheets;
  }
}
