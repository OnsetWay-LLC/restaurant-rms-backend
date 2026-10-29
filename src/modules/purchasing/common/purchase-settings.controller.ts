import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { UpdatePurchaseSettingsDto } from './dto/update-purchase-settings.dto';
import { PurchaseSettingsService } from './purchase-settings.service';
import type { PurchaseSettings } from './purchase-settings.service';

/*
 * PUR — purchasing settings (tolerances, rules).
 */
@Controller('purchasing/settings')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PurchaseSettingsController {
  constructor(private readonly settings: PurchaseSettingsService) {}

  @Get()
  @RequirePermission('pur.settings.view', { scope: 'tenant' })
  get(): Promise<PurchaseSettings> {
    return this.settings.get();
  }

  @Put()
  @RequirePermission('pur.settings.configure', { scope: 'tenant' })
  update(
    @Body() dto: UpdatePurchaseSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PurchaseSettings> {
    return this.settings.update(dto, user.claims.sub);
  }
}
