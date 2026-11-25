import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  CreateSubstituteDto,
  RejectVersionDto,
  SetModifierIngredientsDto,
} from './dto/recipe.dto';
import { RecipeExtrasService } from './recipe-extras.service';
import type {
  ModifierIngredients,
  SubstituteView,
} from './recipe-extras.types';

/*
 * RCP B-3 — modifier option ingredients and substitutes.
 */
@Controller('recipes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipeExtrasController {
  constructor(private readonly service: RecipeExtrasService) {}

  /* ------------------------------ modifier ingredients ------------ */

  @Get('modifier-options/:optionId/ingredients')
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  modifierIngredients(
    @Param('optionId', ParseUUIDPipe) optionId: string,
  ): Promise<ModifierIngredients> {
    return this.service.modifierIngredients(optionId);
  }

  /*
   * Modifiers are restaurant wide, like head-office recipes.
   */
  @Put('modifier-options/:optionId/ingredients')
  @RequirePermission('rcp.recipe.update', { scope: 'tenant' })
  setModifierIngredients(
    @Param('optionId', ParseUUIDPipe) optionId: string,
    @Body() dto: SetModifierIngredientsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ModifierIngredients> {
    return this.service.setModifierIngredients(optionId, dto, user.claims.sub);
  }

  /* ------------------------------ substitutes --------------------- */

  @Get(':id/substitutes')
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  substitutes(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<SubstituteView[]> {
    return this.service.substitutes(id, {
      assignments: user.authorization.assignments,
      userId: user.claims.sub,
    });
  }

  @Post(':id/substitutes')
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  addSubstitute(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateSubstituteDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<SubstituteView> {
    return this.service.addSubstitute(
      id,
      dto,
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  @Post(':id/substitutes/:substituteId/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  approveSubstitute(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('substituteId', ParseUUIDPipe) substituteId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<SubstituteView> {
    return this.service.approveSubstitute(
      id,
      substituteId,
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  /*
   * 3.4 — body { reason }.
   */
  @Post(':id/substitutes/:substituteId/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  rejectSubstitute(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('substituteId', ParseUUIDPipe) substituteId: string,
    @Body() dto: RejectVersionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<SubstituteView> {
    return this.service.rejectSubstitute(
      id,
      substituteId,
      dto.reason,
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  @Delete(':id/substitutes/:substituteId')
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  removeSubstitute(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('substituteId', ParseUUIDPipe) substituteId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<SubstituteView[]> {
    return this.service.removeSubstitute(
      id,
      substituteId,
      user.authorization.assignments,
      user.claims.sub,
    );
  }
}
