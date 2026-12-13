import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { DashboardPreferencesService } from './dashboard-preferences.service';
import type { DashboardPreferences } from './dashboard-preferences.service';

/*
 * The caller's own dashboard choices. No permission code: any signed-in user,
 * and only for himself (the user id always comes from the token).
 */
@Controller('dashboard/preferences')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DashboardPreferencesController {
  constructor(private readonly preferences: DashboardPreferencesService) {}

  @Get()
  get(
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DashboardPreferences> {
    return this.preferences.get(user.claims.sub);
  }

  @Put()
  put(
    @CurrentUser() user: AuthenticatedUserContext,
    @Body() body: unknown,
  ): Promise<DashboardPreferences> {
    return this.preferences.put(user.claims.sub, body);
  }
}
