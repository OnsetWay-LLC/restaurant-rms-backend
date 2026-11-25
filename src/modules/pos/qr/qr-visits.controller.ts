import { Controller, Get, Query, UseGuards } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { VisitsQueryDto } from './kiosk/dto/kiosk.dto';
import { QrVisitsService } from './qr-visits.service';

/* Q1 - "where did the visitors of the public menu come from" (?src= of the printed QR) */
@Controller('pos/qr/reports')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class QrVisitsController {
  constructor(private readonly visits: QrVisitsService) {}

  @Get('menu-visits')
  @RequirePermission('pos.qr.report', { scope: 'any' })
  menuVisits(
    @Query() query: VisitsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.visits.reportForStaff(
      query.branch_id,
      query.from,
      query.to,
      user,
      scope,
    );
  }
}
