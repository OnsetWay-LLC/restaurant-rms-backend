import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { AuditLogService } from '../../system-tools/audit/audit-log.service';
import { contentDisposition } from '../../system-tools/common/send-file';
import { ReportEngineService } from '../catalog/report-engine.service';
import type { CatalogItem } from '../catalog/report-engine.service';
import {
  CustomPreviewDto,
  CustomReportDto,
  OutputCatalogQueryDto,
  OutputDocumentDto,
  OutputFormatQueryDto,
  OutputRunBodyDto,
  OutputSettingsDto,
} from '../dto/report-output.dto';

import { CustomReportsService } from './custom-reports.service';
import type {
  CustomCatalogItem,
  CustomPreview,
  CustomReportRow,
} from './custom-reports.service';
import { DocumentSourceService } from './document-source.service';
import { OUTPUT_FORMATS } from './output.types';
import type { OutputFile, OutputFormat, ResolvedSource } from './output.types';
import { ReportOutputService } from './report-output.service';
import type {
  OutputCapabilities,
  OutputSettings,
} from './report-output.service';

type RawQuery = Record<string, string | string[] | undefined>;

const RESERVED_QUERY = new Set([
  'format',
  'lang',
  'orientation',
  'autoprint',
  'allow_html_fallback',
]);

function first(value: string | string[] | undefined): string | undefined {
  const single = Array.isArray(value) ? value[0] : value;

  return single === undefined || single === '' ? undefined : single;
}

function parseFormat(raw: RawQuery): OutputFormat {
  const value = first(raw.format);

  if (
    value === undefined ||
    !(OUTPUT_FORMATS as readonly string[]).includes(value)
  ) {
    throw new BadRequestException({
      code: 'INVALID_FORMAT',
      message: `format must be one of: ${OUTPUT_FORMATS.join(', ')}.`,
    });
  }

  return value as OutputFormat;
}

function parseBool(value: string | undefined): boolean {
  return value === 'true' || value === '1';
}

export interface OutputCatalogEntry {
  code: string;
  kind: string;
  /* run = POST /reports/output/report/:code ; document = fetch the endpoint, then POST /reports/output/document */
  output_mode: 'run' | 'document';
  formats: OutputFormat[];
  [key: string]: unknown;
}

export interface OutputCatalog {
  common_filters: Record<string, unknown>;
  formats: OutputFormat[];
  groups: { group: string; reports: OutputCatalogEntry[] }[];
  total: number;
}

function send(res: Response, file: OutputFile): void {
  const inline = file.format === 'html';
  const disposition = contentDisposition(file.filename);

  res.setHeader('Content-Type', file.contentType);
  res.setHeader(
    'Content-Disposition',
    inline ? disposition.replace('attachment;', 'inline;') : disposition,
  );
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Report-Export-Id', file.id);
  res.setHeader('X-Report-Sha256', file.sha256);
  res.setHeader('X-Report-Engine', file.engine);
  res.setHeader('X-Report-Format', file.format);
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Disposition, X-Report-Export-Id, X-Report-Sha256, X-Report-Engine, X-Report-Format',
  );
  res.setHeader('Content-Length', String(file.data.length));
  res.end(file.data);
}

/*
 * N3_EXPORTS: every report in Excel / PDF / Word / CSV / print, the
 * data-driven report definitions and the output settings.
 * Fixed prefix /reports/output so no wave-1 / R1 route is shadowed.
 */
@Controller('reports/output')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReportOutputController {
  constructor(
    private readonly output: ReportOutputService,
    private readonly sources: DocumentSourceService,
    private readonly custom: CustomReportsService,
    private readonly engine: ReportEngineService,
    private readonly audit: AuditLogService,
  ) {}

  private async deliver(
    res: Response,
    source: ResolvedSource,
    format: OutputFormat,
    options: { autoprint?: boolean; allowHtmlFallback?: boolean },
    user: AuthenticatedUserContext,
    ip: string,
  ): Promise<void> {
    const file = await this.output.render(source, format, user, options);

    await this.audit.record({
      module: 'RPT',
      action: `reports.output.${file.format}`,
      entityType: 'report_output',
      entityId: file.id,
      actorUserId: user.claims.sub,
      actorName: user.user.full_name,
      details: {
        report: source.reportCode,
        requested_format: format,
        rows: source.doc.rows.length,
        engine: file.engine,
      },
      ip,
    });
    send(res, file);
  }

  /* ---------------------------- discovery ---------------------------- */

  @Get('capabilities')
  @RequirePermission('report.print', { scope: 'any' })
  capabilities(): Promise<OutputCapabilities> {
    return this.output.capabilities();
  }

  @Get('catalog')
  @RequirePermission('report.print', { scope: 'any' })
  async catalog(
    @Query() query: OutputCatalogQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<OutputCatalog> {
    const base = this.engine.catalog(user, query);
    const needle = query.search?.trim().toLowerCase();
    const customRows = (await this.custom.list(false))
      .filter((r) => this.custom.scopeOf(user, r) !== null)
      .filter((r) => (query.group ? r.group_key === query.group : true))
      .filter((r) => (query.module ? r.module === query.module : true))
      .filter((r) =>
        needle
          ? [
              r.title,
              r.title_ar,
              r.code,
              r.description ?? '',
              r.description_ar ?? '',
            ].some((t) => t.toLowerCase().includes(needle))
          : true,
      );
    const groups = new Map<string, OutputCatalogEntry[]>();
    const push = (group: string, entry: OutputCatalogEntry): void => {
      groups.set(group, [...(groups.get(group) ?? []), entry]);
    };
    const wrapBase = (item: CatalogItem): OutputCatalogEntry => ({
      ...item,
      output_mode:
        item.runnable || item.kind === 'endpoint' ? 'run' : 'document',
      formats: [...OUTPUT_FORMATS],
    });
    const wrapCustom = (item: CustomCatalogItem): OutputCatalogEntry => ({
      ...item,
      output_mode: 'run',
      formats: [...OUTPUT_FORMATS],
    });

    for (const g of base.groups) {
      for (const r of g.reports) push(g.group, wrapBase(r));
    }

    for (const r of customRows)
      push(r.group_key, wrapCustom(this.custom.toCatalogItem(r)));

    return {
      common_filters: base.common_filters,
      formats: [...OUTPUT_FORMATS],
      groups: [...groups.entries()].map(([group, reports]) => ({
        group,
        reports,
      })),
      total: base.total + customRows.length,
    };
  }

  /* ----------------------------- settings ---------------------------- */

  @Get('settings')
  @RequirePermission('report.print', { scope: 'any' })
  settings(): Promise<OutputSettings> {
    return this.output.settings();
  }

  @Put('settings')
  @RequirePermission('report.output.configure', { scope: 'tenant' })
  async saveSettings(
    @Body() dto: OutputSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<OutputSettings> {
    const { before, after } = await this.output.saveSettings(dto, user);

    await this.audit.record({
      module: 'RPT',
      action: 'reports.output.settings',
      entityType: 'rpt_output_settings',
      actorUserId: user.claims.sub,
      actorName: user.user.full_name,
      before,
      after,
      ip,
    });

    return after;
  }

  /* ------------------------ custom definitions ----------------------- */

  @Get('custom')
  @RequirePermission('report.custom.manage', { scope: 'tenant' })
  listCustom(): Promise<CustomReportRow[]> {
    return this.custom.list(true);
  }

  @Post('custom/validate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('report.custom.manage', { scope: 'tenant' })
  previewCustom(
    @Body() dto: CustomPreviewDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CustomPreview> {
    return this.custom.preview(dto.definition, dto.params ?? {}, user);
  }

  @Post('custom')
  @RequirePermission('report.custom.manage', { scope: 'tenant' })
  async createCustom(
    @Body() dto: CustomReportDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<CustomReportRow> {
    const row = await this.custom.create(dto, user);

    await this.audit.record({
      module: 'RPT',
      action: 'reports.custom.create',
      entityType: 'rpt_custom_report',
      entityId: row.id,
      actorUserId: user.claims.sub,
      actorName: user.user.full_name,
      after: row,
      ip,
    });

    return row;
  }

  @Get('custom/:id')
  @RequirePermission('report.custom.manage', { scope: 'tenant' })
  getCustom(@Param('id', ParseUUIDPipe) id: string): Promise<CustomReportRow> {
    return this.custom.get(id);
  }

  @Put('custom/:id')
  @RequirePermission('report.custom.manage', { scope: 'tenant' })
  async updateCustom(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CustomReportDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<CustomReportRow> {
    const { before, after } = await this.custom.update(id, dto, user);

    await this.audit.record({
      module: 'RPT',
      action: 'reports.custom.update',
      entityType: 'rpt_custom_report',
      entityId: id,
      actorUserId: user.claims.sub,
      actorName: user.user.full_name,
      before,
      after,
      ip,
    });

    return after;
  }

  @Post('custom/:id/actions/activate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('report.custom.manage', { scope: 'tenant' })
  activate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CustomReportRow> {
    return this.custom.setActive(id, true, user);
  }

  @Post('custom/:id/actions/deactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('report.custom.manage', { scope: 'tenant' })
  deactivate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CustomReportRow> {
    return this.custom.setActive(id, false, user);
  }

  /* ------------------------------ output ----------------------------- */

  /* a catalog report (builder / export / custom definition), run now, in any format */
  @Post('report/:code')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('report.print', { scope: 'any' })
  async runReport(
    @Param('code') code: string,
    @Body() dto: OutputRunBodyDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
    @Headers('authorization') authorization: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const source = await this.sources.fromCatalog(code, dto, user, {
      authorization,
    });

    await this.deliver(
      res,
      source,
      dto.format,
      { autoprint: dto.autoprint, allowHtmlFallback: dto.allow_html_fallback },
      user,
      ip,
    );
  }

  /* a finished run (for example an async run) in any format */
  @Get('run/:id')
  @RequirePermission('report.print', { scope: 'any' })
  async fromRun(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: OutputFormatQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    const source = await this.sources.fromRun(id, query.orientation, user);

    await this.deliver(
      res,
      source,
      query.format,
      {
        autoprint: query.autoprint,
        allowHtmlFallback: query.allow_html_fallback,
      },
      user,
      ip,
    );
  }

  /* a system-tools export (every entity too); other query keys are the export's own filters */
  @Get('export/:key')
  @RequirePermission('report.print', { scope: 'any' })
  async fromExport(
    @Param('key') key: string,
    @Query() raw: RawQuery,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    const format = parseFormat(raw);
    const filters: Record<string, string | undefined> = {};

    for (const [name, value] of Object.entries(raw)) {
      if (!RESERVED_QUERY.has(name)) filters[name] = first(value);
    }

    const lang = first(raw.lang) === 'en' ? 'en' : 'ar';
    const orientationRaw = first(raw.orientation);
    const orientation =
      orientationRaw === 'portrait' || orientationRaw === 'landscape'
        ? orientationRaw
        : undefined;
    const source = await this.sources.fromExport(
      key,
      filters,
      { lang, orientation },
      user,
    );

    await this.deliver(
      res,
      source,
      format,
      {
        autoprint: parseBool(first(raw.autoprint)),
        allowHtmlFallback: parseBool(first(raw.allow_html_fallback)),
      },
      user,
      ip,
    );
  }

  /* any list the screen shows (also the endpoint-kind reports), in any format */
  @Post('document')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('report.print', { scope: 'any' })
  async document(
    @Body() dto: OutputDocumentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    await this.deliver(
      res,
      this.sources.fromDocument(dto),
      dto.format,
      { autoprint: dto.autoprint, allowHtmlFallback: dto.allow_html_fallback },
      user,
      ip,
    );
  }
}
