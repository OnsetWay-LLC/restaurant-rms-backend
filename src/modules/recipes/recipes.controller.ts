import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { UpdateRecipeSettingsDto } from './dto/update-recipe-settings.dto';
import { RecipeSettingsService } from './recipe-settings.service';
import type { RecipeSettingsView } from './recipes.types';

/*
 * RCP — recipes and costing.
 */
@Controller('recipes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipesController {
  constructor(private readonly settingsService: RecipeSettingsService) {}

  /* ------------------------------ settings ------------------------ */

  @Get('settings')
  @RequirePermission('rcp.settings.view', { scope: 'any' })
  settings(): Promise<RecipeSettingsView> {
    return this.settingsService.get();
  }

  /*
   * The service checks per field, at restaurant level only:
   * kitchen fields → rcp.settings.configure, cost fields →
   * rcp.settings.configure_cost.
   */
  @Put('settings')
  @RequirePermission('rcp.settings.view', { scope: 'any' })
  updateSettings(
    @Body() dto: UpdateRecipeSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeSettingsView> {
    return this.settingsService.update(
      dto,
      user.authorization.assignments,
      user.claims.sub,
    );
  }
}
