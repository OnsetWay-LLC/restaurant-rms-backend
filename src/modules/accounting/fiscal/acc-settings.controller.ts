import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { UpdateAccSettingsDto } from './dto/update-acc-settings.dto';

import { FiscalService } from './fiscal.service';

import type { AccSettingsView } from './fiscal.types';

/*
 * Accounting settings — parent (tenant) only.
 */
@Controller('accounting/settings')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class AccSettingsController {
  constructor(private readonly fiscalService: FiscalService) {}

  @Get()
  @RequirePermission('acc.period.view', { scope: 'tenant' })
  getSettings(): Promise<AccSettingsView> {
    return this.fiscalService.getSettings();
  }

  @Put()
  @RequirePermission('acc.settings.configure', { scope: 'tenant' })
  updateSettings(
    @Body() dto: UpdateAccSettingsDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<AccSettingsView> {
    return this.fiscalService.updateSettings(dto, currentUser.claims.sub);
  }
}
