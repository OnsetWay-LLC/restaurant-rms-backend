import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { ExportService } from '../../system-tools/export/export.service';
import { ReportBridgeService } from '../bridge/report-bridge.service';
import type { ForwardHeaders } from '../bridge/report-bridge.service';
import {
  ALL_DEFINITIONS,
  ReportEngineService,
} from '../catalog/report-engine.service';
import type { RunRow, StoredResult } from '../catalog/report-engine.service';
import type { OutputRunBodyDto } from '../dto/report-output.dto';
import type { PrintDocumentDto } from '../dto/report-engine.dto';
import { documentFromExport } from '../print/report-print.service';
import type { PrintDocument } from '../print/report-print.types';

import { CustomReportsService } from './custom-reports.service';
import type { ResolvedSource } from './output.types';

const APP = 'app';
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function orientationFor(
  requested: 'portrait' | 'landscape' | undefined,
  columnCount: number,
): 'portrait' | 'landscape' {
  return requested ?? (columnCount > 6 ? 'landscape' : 'portrait');
}

function documentFromStored(
  result: StoredResult,
  orientation: 'portrait' | 'landscape' | undefined,
): PrintDocument {
  const truncatedNote =
    result.lang === 'ar'
      ? 'النتيجة مقتطعة عند الحد الأقصى للصفوف.'
      : 'Result truncated at the row limit.';

  return {
    title: result.title,
    description: result.description,
    filters: result.filters,
    columns: result.columns,
    rows: result.rows,
    totals: result.totals,
    note: result.note
      ? result.truncated
        ? `${result.note} ${truncatedNote}`
        : result.note
      : result.truncated
        ? truncatedNote
        : null,
    lang: result.lang,
    orientation: orientationFor(orientation, result.columns.length),
  };
}

/*
 * N3_EXPORTS: turns every kind of report into one PrintDocument so that the
 * same data can be written as PDF, Excel, Word, CSV or print. Nothing here
 * re-implements a report: builders and exports run through the R1 engine
 * (same permission checks, branch scope and filters), custom definitions
 * through CustomReportsService, and the screen's own list through the
 * ad-hoc document.
 */
@Injectable()
export class DocumentSourceService {
  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly databaseService: DatabaseService,
    private readonly engine: ReportEngineService,
    private readonly custom: CustomReportsService,
    private readonly bridge: ReportBridgeService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* a catalog report (builder, export or custom definition) run now */
  async fromCatalog(
    code: string,
    dto: OutputRunBodyDto,
    user: AuthenticatedUserContext,
    forward: ForwardHeaders = {},
  ): Promise<ResolvedSource> {
    const lang = dto.lang ?? 'ar';
    const custom = await this.custom.find(code);

    if (custom) {
      const { doc, branchId } = await this.custom.runDocument(
        custom,
        dto.params ?? {},
        lang,
        dto.orientation,
        user,
      );

      return {
        doc,
        extra: [],
        kind: 'report_run',
        reportCode: code,
        branchId,
        params: dto.params ?? {},
        runId: null,
      };
    }

    /* T1: endpoint-kind reports run through the report bridge */
    const endpoint = ALL_DEFINITIONS().find(
      (d) => d.code === code && d.source.kind === 'endpoint',
    );

    if (endpoint) {
      return this.bridge.resolve(endpoint, dto, user, forward);
    }

    const ran = await this.engine.run(
      code,
      { params: dto.params, lang, mode: 'sync', orientation: dto.orientation },
      user,
    );
    const runId = String(ran.body.run_id);

    return this.fromRun(runId, dto.orientation, user);
  }

  /* a finished (possibly async) run of the R1 engine, owned by the caller */
  async fromRun(
    id: string,
    orientation: 'portrait' | 'landscape' | undefined,
    user: AuthenticatedUserContext,
  ): Promise<ResolvedSource> {
    const row = await this.db()('rpt_report_runs')
      .withSchema(APP)
      .where({ id })
      .select<RunRow[]>('*')
      .first();

    if (!row || row.requested_by !== user.claims.sub) {
      throw new NotFoundException({
        code: 'RUN_NOT_FOUND',
        message: 'Report run was not found.',
      });
    }

    if (row.status !== 'completed' || !row.result) {
      throw new UnprocessableEntityException({
        code: 'RUN_NOT_READY',
        message: `The run is '${row.status}'.`,
        status: row.status,
      });
    }

    return {
      doc: documentFromStored(row.result, orientation),
      extra: [],
      kind: 'report_run',
      reportCode: row.report_code,
      branchId: row.result.branch_id,
      params: row.params,
      runId: row.id,
    };
  }

  /* a system-tools export (entities included), every sheet */
  async fromExport(
    key: string,
    filters: Record<string, string | undefined>,
    options: { lang: 'ar' | 'en'; orientation?: 'portrait' | 'landscape' },
    user: AuthenticatedUserContext,
  ): Promise<ResolvedSource> {
    const exportService = this.moduleRef.get(ExportService, { strict: false });
    const part = await exportService.collectExport(key, filters, user);
    const orientation = orientationFor(
      options.orientation,
      part.tables[0]?.columns.length ?? 0,
    );
    const doc = documentFromExport(part, options.lang, orientation);
    const extra: PrintDocument[] = part.tables.slice(1).map((table) =>
      documentFromExport(
        {
          ...part,
          tables: [table],
          title: table.name,
          title_ar: table.name_ar ?? table.name,
        },
        options.lang,
        orientation,
      ),
    );

    if (extra.length > 0) {
      const names = extra.map((e) => e.title).join(', ');
      const note =
        options.lang === 'ar'
          ? `أوراق أخرى في ملف إكسل: ${names}`
          : `Other sheets (Excel only): ${names}`;

      doc.note = doc.note ? `${doc.note} ${note}` : note;
    }

    const branch = part.filters.branch_id;

    return {
      doc,
      extra,
      kind: 'export_print',
      reportCode: `export.${key}`,
      branchId: branch !== undefined && UUID_RE.test(branch) ? branch : null,
      params: part.filters,
      runId: null,
    };
  }

  /* the screen's own list */
  fromDocument(dto: PrintDocumentDto): ResolvedSource {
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
      orientation: orientationFor(dto.orientation, dto.columns.length),
    };

    return {
      doc,
      extra: [],
      kind: 'adhoc',
      reportCode: dto.report_code ?? null,
      branchId: dto.branch_id ?? null,
      params: { title: dto.title },
      runId: null,
    };
  }
}
