import { Controller, Get, Query, UseGuards } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { DashboardOverviewService } from './dashboard-overview.service';
import { OverviewQueryDto } from './dto/overview.dto';

/*
 * The permission check is inside the service: dashboard.view (with amounts)
 * or dashboard.operations.view (without amounts); neither = 403 FORBIDDEN.
 */
@Controller('dashboard/overview')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DashboardOverviewController {
  constructor(private readonly overview: DashboardOverviewService) {}

  @Get()
  get(
    @Query() query: OverviewQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<Record<string, unknown>> {
    return this.overview.overview(query, user);
  }
}
