import {
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef, Reflector } from '@nestjs/core';
import type { Type } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { ValidationError } from 'class-validator';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { DatabaseService } from '../../../database/database.service';
import { SysAuditService } from '../audit/sys-audit.service';
import { buildCsv } from '../common/csv-writer';
import { parseCsv } from '../common/csv-reader';
import { CSV_CONTENT_TYPE, XLSX_CONTENT_TYPE } from '../common/send-file';
import { buildXlsx } from '../common/xlsx-writer';
import { readXlsx } from '../common/xlsx-reader';
import { ZipFormatError } from '../common/zip';

import { IMPORTERS } from './importers';
import type {
  ImportColumn,
  ImportCommitReport,
  ImportCommitRow,
  ImportContext,
  ImporterDef,
  ImportReport,
  ImportRowError,
  UploadedImportFile,
} from './import.types';

export interface ImportCatalogItem {
  key: string;
  title: string;
  title_ar: string;
  module: string;
  permission: string;
  columns: ImportColumn[];
  template_url: string;
  max_rows: number;
}

export interface TemplateFile {
  filename: string;
  contentType: string;
  data: Buffer;
}

interface ValidRow {
  row: number;
  instance: object;
}

interface Analysis {
  report: ImportReport;
  valid: ValidRow[];
  ctx: ImportContext;
}

function flatten(
  errors: ValidationError[],
): { column: string; message: string }[] {
  const out: { column: string; message: string }[] = [];

  for (const error of errors) {
    for (const message of Object.values(error.constraints ?? {})) {
      out.push({ column: error.property, message });
    }

    out.push(...flatten(error.children ?? []));
  }

  return out;
}

function normalizeHeader(value: string): string {
  return value
    .trim()
    .replace(/\*$/, '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

/* undo the apostrophe our CSV writer puts before = + - @ */
function unguard(value: string): string {
  return /^'[=+\-@]/.test(value) ? value.slice(1) : value;
}

@Injectable()
export class ImportService {
  private readonly logger = new Logger(ImportService.name);
  private readonly guard: PermissionGuard;
  private readonly maxRows: number;

  constructor(
    reflector: Reflector,
    private readonly moduleRef: ModuleRef,
    private readonly databaseService: DatabaseService,
    private readonly audit: SysAuditService,
    config: ConfigService,
  ) {
    this.guard = new PermissionGuard(reflector);

    const rows = Number(config.get<string>('IMPORT_MAX_ROWS') ?? '2000');

    this.maxRows = Number.isFinite(rows)
      ? Math.min(20000, Math.max(10, rows))
      : 2000;
  }

  /* ----------------------------- catalog ----------------------------- */

  catalog(user: AuthenticatedUserContext): ImportCatalogItem[] {
    return IMPORTERS.filter((def) => this.allowed(user, def)).map((def) => ({
      key: def.key,
      title: def.title,
      title_ar: def.title_ar,
      module: def.module,
      permission: def.permission,
      columns: def.columns,
      template_url: `/api/v1/imports/${def.key}/template`,
      max_rows: this.maxRows,
    }));
  }

  template(
    key: string,
    format: 'xlsx' | 'csv',
    user: AuthenticatedUserContext,
  ): TemplateFile {
    const def = this.definition(key);

    this.assertAllowed(user, def);

    const headers = def.columns.map((c) => c.name);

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
          columns: headers.map((header) => ({ header, width: 22 })),
          rows: [],
        },
        {
          name: 'Instructions',
          columns: [
            { header: 'Column', width: 24 },
            { header: 'Required', width: 10 },
            { header: 'Description', width: 50 },
            { header: 'الوصف', width: 40 },
            { header: 'Example', width: 24 },
          ],
          rows: def.columns.map((c) => [
            c.name,
            c.required ? 'yes' : 'no',
            c.description,
            c.description_ar,
            c.example,
          ]),
          autoFilter: false,
        },
      ]),
    };
  }

  /* ---------------------------- dry run ------------------------------ */

  async validate(
    key: string,
    file: UploadedImportFile | undefined,
    sheet: string | undefined,
    user: AuthenticatedUserContext,
    ip: string | null,
  ): Promise<ImportReport> {
    const def = this.definition(key);

    this.assertAllowed(user, def);

    const { report } = await this.analyse(def, file, sheet, user);

    await this.audit.record({
      actorUserId: user.claims.sub,
      action: 'import.validate',
      entityType: 'import',
      entityId: def.key,
      details: {
        file: report.file_name,
        rows: report.total_rows,
        invalid: report.invalid_rows,
      },
      ip,
    });

    return report;
  }

  /* ----------------------------- commit ------------------------------ */

  /*
   * Every row is validated first (DTO rules + lookups + duplicates in the
   * file). Without skip_invalid a single bad row stops everything (422,
   * nothing written). Rows are then created one by one through the same
   * service method the normal screen uses, so every business rule applies;
   * a row the service refuses (for example a duplicate SKU already in the
   * database) is reported as failed and the rest continue. There is no
   * single transaction around all rows (each service opens its own).
   */
  async commit(
    key: string,
    file: UploadedImportFile | undefined,
    sheet: string | undefined,
    skipInvalid: boolean,
    user: AuthenticatedUserContext,
    ip: string | null,
  ): Promise<ImportCommitReport> {
    const def = this.definition(key);

    this.assertAllowed(user, def);

    const { report, valid, ctx } = await this.analyse(def, file, sheet, user);

    if (report.invalid_rows > 0 && !skipInvalid) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_VALIDATION_FAILED',
        message:
          'The file has invalid rows; nothing was imported. Fix them or send skip_invalid=true.',
        report,
      });
    }

    const results: ImportCommitRow[] = [];
    const invalidRows = new Set(report.errors.map((e) => e.row));

    for (const row of valid) {
      try {
        const id = await def.create(row.instance, ctx);

        results.push({
          row: row.row,
          status: 'created',
          id,
          code: null,
          message: null,
        });
      } catch (error) {
        const failure = this.describe(error);

        results.push({
          row: row.row,
          status: 'failed',
          id: null,
          code: failure.code,
          message: failure.message,
        });
      }
    }

    for (const rowNumber of invalidRows) {
      results.push({
        row: rowNumber,
        status: 'skipped',
        id: null,
        code: 'IMPORT_ROW_INVALID',
        message: 'The row has validation errors.',
      });
    }

    results.sort((a, b) => a.row - b.row);

    const created = results.filter((r) => r.status === 'created').length;
    const failed = results.filter((r) => r.status === 'failed').length;
    const skipped = results.filter((r) => r.status === 'skipped').length;

    await this.audit.record({
      actorUserId: user.claims.sub,
      action: 'import.commit',
      entityType: 'import',
      entityId: def.key,
      details: {
        file: report.file_name,
        rows: report.total_rows,
        created,
        failed,
        skipped,
      },
      ip,
    });

    return { ...report, created, failed, skipped, results };
  }

  /* ----------------------------- helpers ----------------------------- */

  private definition(key: string): ImporterDef {
    const def = IMPORTERS.find((entry) => entry.key === key);

    if (!def) {
      throw new NotFoundException({
        code: 'IMPORT_NOT_FOUND',
        message: `There is no import called '${key}'.`,
      });
    }

    return def;
  }

  private allowed(user: AuthenticatedUserContext, def: ImporterDef): boolean {
    if (def.permissionScope === 'any') {
      try {
        this.guard.resolveDataScope(
          user.authorization.assignments,
          def.permission,
        );

        return true;
      } catch {
        return false;
      }
    }

    /* restaurant-wide permission, same rule as a scope 'tenant' route */
    const grants = user.authorization.assignments
      .filter((assignment) => assignment.scope_type === 'tenant')
      .flatMap((assignment) => assignment.permissions)
      .filter((grant) => grant.code === def.permission);

    return (
      grants.some((grant) => grant.effect === 'allow') &&
      !grants.some((grant) => grant.effect === 'deny')
    );
  }

  private assertAllowed(
    user: AuthenticatedUserContext,
    def: ImporterDef,
  ): void {
    if (!this.allowed(user, def)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'PERMISSION_DENIED',
        message: `Permission '${def.permission}' is required.`,
        required_permission: def.permission,
        scope: def.permissionScope,
      });
    }
  }

  private describe(error: unknown): { code: string; message: string } {
    if (error instanceof HttpException) {
      const body = error.getResponse();

      if (typeof body === 'string') {
        return { code: 'IMPORT_ROW_FAILED', message: body };
      }

      const record = body as { code?: unknown; message?: unknown };
      const message = Array.isArray(record.message)
        ? record.message.map(String).join('; ')
        : typeof record.message === 'string'
          ? record.message
          : error.message;

      return {
        code:
          typeof record.code === 'string' ? record.code : 'IMPORT_ROW_FAILED',
        message,
      };
    }

    this.logger.error(
      `Import row failed: ${error instanceof Error ? error.message : String(error)}`,
    );

    return {
      code: 'IMPORT_ROW_FAILED',
      message: 'Unexpected error while creating the row.',
    };
  }

  private table(
    file: UploadedImportFile | undefined,
    sheet?: string,
  ): string[][] {
    if (!file || file.size === 0) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_FILE_REQUIRED',
        message: "Send the file in the multipart field 'file' (.xlsx or .csv).",
      });
    }

    const isZip = file.buffer[0] === 0x50 && file.buffer[1] === 0x4b;

    try {
      const rows = isZip
        ? readXlsx(file.buffer, sheet, { maxRows: this.maxRows + 50 }).rows
        : parseCsv(file.buffer);

      return rows.map((row) => row.map(unguard));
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

  private async analyse(
    def: ImporterDef,
    file: UploadedImportFile | undefined,
    sheet: string | undefined,
    user: AuthenticatedUserContext,
  ): Promise<Analysis> {
    const table = this.table(file, sheet);
    const fileName = file?.originalname ?? '';

    if (table.length === 0) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_FILE_EMPTY',
        message: 'The file has no header row.',
      });
    }

    const headers = table[0].map(normalizeHeader);
    const known = new Set(def.columns.map((c) => c.name));
    const missing = def.columns
      .filter((c) => c.required && !headers.includes(c.name))
      .map((c) => c.name);

    if (missing.length > 0) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_COLUMNS_MISSING',
        message: `Missing required column(s): ${missing.join(', ')}.`,
        missing,
      });
    }

    const dataRows: { row: number; values: Record<string, string> }[] = [];

    table.slice(1).forEach((cells, index) => {
      if (cells.every((cell) => cell.trim() === '')) {
        return;
      }

      const values: Record<string, string> = {};

      headers.forEach((header, column) => {
        if (known.has(header)) {
          values[header] = (cells[column] ?? '').trim();
        }
      });

      dataRows.push({ row: index + 2, values });
    });

    if (dataRows.length === 0) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_FILE_EMPTY',
        message: 'The file has a header but no data rows.',
      });
    }

    if (dataRows.length > this.maxRows) {
      throw new UnprocessableEntityException({
        code: 'IMPORT_TOO_MANY_ROWS',
        message: `A file may have at most ${this.maxRows} rows; split it.`,
      });
    }

    const ctx: ImportContext = {
      user,
      db: this.databaseService.getConnection(),
      get: <T>(token: Type<T>): T =>
        this.moduleRef.get(token, { strict: false }),
      cache: new Map(),
    };

    const errors: ImportRowError[] = [];
    const valid: ValidRow[] = [];
    const preview: Record<string, unknown>[] = [];
    const seen = new Map<string, number>();

    for (const entry of dataRows) {
      const prepared = await def.prepare(entry.values, ctx);
      const rowErrors: ImportRowError[] = prepared.errors.map((issue) => ({
        row: entry.row,
        column: issue.column,
        message: issue.message,
      }));

      if (prepared.uniqueKey) {
        const first = seen.get(prepared.uniqueKey);

        if (first !== undefined) {
          rowErrors.push({
            row: entry.row,
            column: null,
            message: `Duplicate of row ${first} in the same file.`,
          });
        } else {
          seen.set(prepared.uniqueKey, entry.row);
        }
      }

      const instance = plainToInstance(def.dto, prepared.input);
      const violations = await validate(instance, {
        whitelist: true,
        forbidNonWhitelisted: true,
        forbidUnknownValues: false,
      });

      /* a missing id is already explained by the lookup error */
      const explained = new Set(rowErrors.map((e) => e.column));

      for (const violation of flatten(violations)) {
        if (
          violation.column === 'base_uom_id' &&
          explained.has('base_uom_code')
        ) {
          continue;
        }

        rowErrors.push({
          row: entry.row,
          column: violation.column,
          message: violation.message,
        });
      }

      if (rowErrors.length > 0) {
        errors.push(...rowErrors);
      } else {
        valid.push({ row: entry.row, instance });

        if (preview.length < 5) {
          preview.push(prepared.input);
        }
      }
    }

    const invalidRows = new Set(errors.map((e) => e.row)).size;

    return {
      ctx,
      valid,
      report: {
        key: def.key,
        file_name: fileName,
        total_rows: dataRows.length,
        valid_rows: valid.length,
        invalid_rows: invalidRows,
        ignored_columns: table[0]
          .map(normalizeHeader)
          .filter((header) => header !== '' && !known.has(header)),
        errors,
        preview,
      },
    };
  }
}
