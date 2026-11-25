import { Controller, Get, Query, UseGuards } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { QrReportQueryDto } from './dto/qr-report.dto';
import { QrReportsService } from './qr-reports.service';

/* F12 - QR service reports. */
@Controller('pos/qr/reports')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class QrReportsController {
  constructor(private readonly reports: QrReportsService) {}

  @Get('summary')
  @RequirePermission('pos.qr.report', { scope: 'any' })
  summary(
    @Query() query: QrReportQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.reports.summary(query, user, scope);
  }

  @Get('response-times')
  @RequirePermission('pos.qr.report', { scope: 'any' })
  responseTimes(
    @Query() query: QrReportQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.reports.responseTimesReport(query, user, scope);
  }

  @Get('peak-hours')
  @RequirePermission('pos.qr.report', { scope: 'any' })
  peakHours(
    @Query() query: QrReportQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.reports.peakHoursReport(query, user, scope);
  }
}
