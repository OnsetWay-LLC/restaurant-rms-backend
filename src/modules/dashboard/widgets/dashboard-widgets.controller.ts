import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { DashboardWidgetsService } from './dashboard-widgets.service';
import { WidgetQueryDto } from './dto/widget.dto';

/*
 * The permission check is inside the service (each box has its own codes and
 * each part of it too): no code of the box = 403 FORBIDDEN, unknown key = 404.
 */
@Controller('dashboard/widgets')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DashboardWidgetsController {
  constructor(private readonly widgets: DashboardWidgetsService) {}

  @Get(':key')
  get(
    @Param('key') key: string,
    @Query() query: WidgetQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ key: string; generated_at: string; data: unknown }> {
    return this.widgets.widget(key, query, user);
  }
}
