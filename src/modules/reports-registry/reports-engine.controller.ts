import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { AuditLogService } from '../system-tools/audit/audit-log.service';
import { contentDisposition } from '../system-tools/common/send-file';

import { ReportEngineService } from './catalog/report-engine.service';
import type { RunRow } from './catalog/report-engine.service';
import { RoleMatrixService } from './catalog/role-matrix.service';
import {
  CatalogQueryDto,
  ListExportsQueryDto,
  ListRunsQueryDto,
  PrintDocumentDto,
  PrintQueryDto,
  RoleMatrixQueryDto,
  RunPrintBodyDto,
  RunReportDto,
  RunResultQueryDto,
  UpdateBrandingDto,
  LogoUploadDto,
} from './dto/report-engine.dto';
import { BrandingService } from './print/branding.service';
import type { PrintProfileRow } from './print/branding.service';
import { ReportPrintService } from './print/report-print.service';
import type { PrintedFile } from './print/report-print.service';

const LOGO_UPLOAD = FileInterceptor('file', {
  limits: { fileSize: 1024 * 1024 + 1, files: 1 },
});

function sendPrinted(
  res: Response,
  file: PrintedFile,
  extra?: Record<string, string>,
): void {
  res.setHeader('Content-Type', file.contentType);
  res.setHeader(
    'Content-Disposition',
    contentDisposition(file.filename).replace('attachment;', 'inline;'),
  );
  res.setHeader('X-Report-Export-Id', file.id);
  res.setHeader('X-Report-Sha256', file.sha256);
  res.setHeader('X-Report-Engine', file.engine);

  for (const [k, v] of Object.entries(extra ?? {})) res.setHeader(k, v);

  res.send(file.data);
}

/*
 * R1_RPT: report catalog, filters, async runs, letterhead printing, branding
 * and the role-matrix export. Fixed prefixes only, so the wave-1 routes
 * (certified-catalog, template, issued, verify) are never shadowed.
 */
@Controller('reports')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReportsEngineController {
  constructor(
    private readonly engine: ReportEngineService,
    private readonly printer: ReportPrintService,
    private readonly branding: BrandingService,
    private readonly matrix: RoleMatrixService,
    private readonly audit: AuditLogService,
  ) {}

  @Get('catalog')
  @RequirePermission('report.print', { scope: 'any' })
  catalog(
    @Query() query: CatalogQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.engine.catalog(user, query);
  }

  @Get('filters/presets')
  @RequirePermission('report.print', { scope: 'any' })
  async presets() {
    return this.engine.presets(await this.engine.timezone());
  }

  /* ------------------------------ runs ------------------------------- */

  @Get('runs')
  @RequirePermission('report.print', { scope: 'any' })
  runs(
    @Query() query: ListRunsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.engine.listRuns(user, {
      page: query.page ?? 1,
      limit: query.limit ?? 25,
      report_code: query.report_code,
      status: query.status,
    });
  }

  @Get('runs/:id')
  @RequirePermission('report.print', { scope: 'any' })
  run(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.engine.getRun(id, user);
  }

  @Get('runs/:id/result')
  @RequirePermission('report.print', { scope: 'any' })
  result(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: RunResultQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.engine.runResult(id, user, query.page ?? 1, query.limit ?? 100);
  }

  @Get('runs/:id/print')
  @RequirePermission('report.print', { scope: 'any' })
  async printRun(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PrintQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): Promise<void> {
    sendPrinted(
      res,
      await this.engine.printRun(id, user, {
        autoprint: query.autoprint,
        orientation: query.orientation,
      }),
    );
  }

  @Post('runs/:id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('report.print', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<Omit<RunRow, 'result' | 'branch_scope'>> {
    return this.engine.cancelRun(id, user);
  }

  /* ---------------------------- print records ------------------------ */

  @Get('exports')
  @RequirePermission('report.print', { scope: 'any' })
  exports(
    @Query() query: ListExportsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.printer.list(
      user,
      this.engine.holds(user, 'report.issued.view'),
      {
        page: query.page ?? 1,
        limit: query.limit ?? 25,
        kind: query.kind,
      },
    );
  }

  /* any list the frontend shows */
  @Post('print')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('report.print', { scope: 'any' })
  async printAdhoc(
    @Body() dto: PrintDocumentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): Promise<void> {
    sendPrinted(res, await this.engine.printAdhoc(dto, user));
  }

  /* a system-tools export as a letterhead (optionally certified) report */
  @Get('export-print/:key')
  @RequirePermission('report.print', { scope: 'any' })
  async printExport(
    @Param('key') key: string,
    @Query() query: PrintQueryDto & Record<string, string | undefined>,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    const {
      lang,
      autoprint,
      orientation,
      certify,
      branch_id: branchId,
      ...filters
    } = query;
    const out = await this.engine.printExport(
      key,
      filters,
      { lang, autoprint, orientation, certify, branch_id: branchId },
      user,
      ip,
    );

    sendPrinted(
      res,
      out.file,
      out.stamp
        ? {
            'X-Certified-Serial': out.stamp.serial_no,
            'X-Verify-Code': out.stamp.verify_code,
          }
        : undefined,
    );
  }

  /* ------------------------------ matrix ----------------------------- */

  @Get('role-matrix')
  @RequirePermission('sec.role_matrix.export', { scope: 'tenant' })
  async roleMatrix(
    @Query() query: RoleMatrixQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.matrix.export(
      query.format ?? 'xlsx',
      query.lang ?? 'ar',
      query.autoprint === true,
      user,
    );

    await this.audit.record({
      module: 'RPT',
      action: 'reports.role_matrix.export',
      entityType: 'role_matrix',
      actorUserId: user.claims.sub,
      actorName: user.user.full_name,
      details: { format: query.format ?? 'xlsx' },
      ip,
    });
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', contentDisposition(file.filename));
    res.send(file.data);
  }

  /* ----------------------------- branding ---------------------------- */

  @Get('branding')
  @RequirePermission('report.print', { scope: 'any' })
  brandingList(): Promise<PrintProfileRow[]> {
    return this.branding.list();
  }

  @Put('branding')
  @RequirePermission('report.branding.manage', { scope: 'tenant' })
  async brandingUpdate(
    @Body() dto: UpdateBrandingDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<PrintProfileRow> {
    const { before, after } = await this.branding.update(dto, user.claims.sub);

    await this.audit.record({
      module: 'RPT',
      action: 'reports.branding.update',
      entityType: 'rpt_print_profile',
      entityId: after.id,
      actorUserId: user.claims.sub,
      actorName: user.user.full_name,
      before,
      after,
      ip,
    });

    return after;
  }

  @Post('branding/logo')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('report.branding.manage', { scope: 'tenant' })
  @UseInterceptors(LOGO_UPLOAD)
  async brandingLogo(
    @UploadedFile()
    file: { originalname: string; size: number; buffer: Buffer } | undefined,
    @Body() body: LogoUploadDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<PrintProfileRow> {
    const row = await this.branding.uploadLogo(
      file,
      body.branch_id ?? null,
      user.claims.sub,
    );

    await this.audit.record({
      module: 'RPT',
      action: 'reports.branding.logo',
      entityType: 'rpt_print_profile',
      entityId: row.id,
      actorUserId: user.claims.sub,
      actorName: user.user.full_name,
      details: { branch_id: body.branch_id ?? null },
      ip,
    });

    return row;
  }

  /* -------------------- run / print one report (last) ---------------- */

  @Post(':code/runs')
  @RequirePermission('report.print', { scope: 'any' })
  async runReport(
    @Param('code') code: string,
    @Body() dto: RunReportDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): Promise<void> {
    const out = await this.engine.run(code, dto, user);

    res.status(out.http).json(out.body);
  }

  @Post(':code/print')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('report.print', { scope: 'any' })
  async printReport(
    @Param('code') code: string,
    @Body() dto: RunReportDto & RunPrintBodyDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): Promise<void> {
    sendPrinted(res, await this.engine.printReport(code, dto, user));
  }
}
