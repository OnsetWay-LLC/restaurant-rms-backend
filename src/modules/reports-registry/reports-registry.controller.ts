import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  Put,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { AuditLogService } from '../system-tools/audit/audit-log.service';

import {
  CERTIFIED_REPORT_CATALOG,
  CertifiedReportsService,
} from './certified-reports.service';
import type {
  CertificationStamp,
  IssuedReportRow,
  ReportTemplateRow,
} from './certified-reports.service';
import {
  ListIssuedReportsQueryDto,
  RevokeIssuedReportDto,
  UpdateReportTemplateDto,
} from './dto/reports-registry.dto';

/*
 * Certified reports registry (FR-RPT-015..018). The stamp itself is added
 * by the system-tools export: GET /exports/trial-balance?certify=true ...
 */
@Controller('reports')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReportsRegistryController {
  constructor(
    private readonly certified: CertifiedReportsService,
    private readonly audit: AuditLogService,
  ) {}

  @Get('certified-catalog')
  @RequirePermission('report.issued.view', { scope: 'tenant' })
  catalog(): typeof CERTIFIED_REPORT_CATALOG {
    return CERTIFIED_REPORT_CATALOG;
  }

  /* header / footer / certification phrase used on every certified report */
  @Get('template')
  @RequirePermission('report.issued.view', { scope: 'tenant' })
  getTemplate(): Promise<ReportTemplateRow> {
    return this.certified.getTemplate();
  }

  @Put('template')
  @RequirePermission('report.template.manage', { scope: 'tenant' })
  async updateTemplate(
    @Body() dto: UpdateReportTemplateDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<ReportTemplateRow> {
    const { before, after } = await this.certified.updateTemplate(
      dto,
      user.claims.sub,
    );

    await this.audit.record({
      module: 'RPT',
      action: 'reports.template.update',
      entityType: 'rpt_template',
      entityId: '1',
      actorUserId: user.claims.sub,
      actorName: user.user.full_name,
      before,
      after,
      ip,
    });

    return after;
  }

  @Get('issued')
  @RequirePermission('report.issued.view', { scope: 'tenant' })
  list(@Query() query: ListIssuedReportsQueryDto) {
    return this.certified.list({
      ...query,
      page: query.page ?? 1,
      limit: query.limit ?? 25,
    });
  }

  /* by id or by serial number (RPT-2026-000001) */
  @Get('issued/:id')
  @RequirePermission('report.issued.view', { scope: 'tenant' })
  get(
    @Param('id') id: string,
  ): Promise<IssuedReportRow & { stamp: CertificationStamp }> {
    return this.certified.get(id);
  }

  @Post('issued/:id/actions/revoke')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('report.issued.revoke', { scope: 'tenant' })
  revoke(
    @Param('id') id: string,
    @Body() dto: RevokeIssuedReportDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<IssuedReportRow> {
    return this.certified.revoke(
      id,
      dto.reason,
      { id: user.claims.sub, name: user.user.full_name },
      ip,
    );
  }
}
