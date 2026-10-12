import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { Auto86SettingsDto } from './dto/availability.dto';
import { RecipeAvailabilityService } from './recipe-availability.service';
import type {
  Auto86RunResult,
  RecipeAvailability,
} from './recipe-availability.types';

/*
 * RCP B-4b — automatic 86 (FR-RCP-012). Registered before
 * RecipeBookController so /recipes/availability/check is not read as
 * /recipes/:id/...
 */
@Controller('recipes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipeAvailabilityController {
  constructor(private readonly service: RecipeAvailabilityService) {}

  /*
   * "Check now" — same check as the timer.
   */
  @Post('availability/check')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  check(): Promise<Auto86RunResult> {
    return this.service.run('manual');
  }

  @Get(':id/availability')
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  availability(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<RecipeAvailability> {
    return this.service.availability(id, scope);
  }

  @Patch(':id/auto-86-settings')
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  setAuto86(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: Auto86SettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<RecipeAvailability> {
    return this.service.setAuto86(
      id,
      dto.enabled,
      user.authorization.assignments,
      user.claims.sub,
      scope,
    );
  }
}
