import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { UpdateInventorySettingsDto } from './dto/update-inventory-settings.dto';

import { InventorySettingsService } from './inventory-settings.service';

import type { InventorySettings } from './inventory-settings.types';

@Controller('inventory/settings')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class InventorySettingsController {
  constructor(
    private readonly inventorySettingsService: InventorySettingsService,
  ) {}

  @Get()
  @RequirePermission('inv.settings.configure', { scope: 'tenant' })
  getSettings(): Promise<InventorySettings> {
    return this.inventorySettingsService.getSettings();
  }

  @Put()
  @RequirePermission('inv.settings.configure', { scope: 'tenant' })
  updateSettings(
    @Body() dto: UpdateInventorySettingsDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<InventorySettings> {
    return this.inventorySettingsService.updateSettings(
      dto,
      currentUser.claims.sub,
      currentUser,
    );
  }
}
