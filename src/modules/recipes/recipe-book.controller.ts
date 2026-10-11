import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  CreateRecipeDto,
  IngredientDto,
  IngredientOptionsQueryDto,
  ListRecipesQueryDto,
  UpdateIngredientDto,
  UpdateRecipeDto,
  UpdateVersionDto,
} from './dto/recipe.dto';
import { RecipeBookService } from './recipe-book.service';
import type {
  IngredientOption,
  RecipeDetail,
  RecipeListRow,
  RecipeVersion,
  VersionDetail,
} from './recipe-book.types';

/*
 * RCP B-1a — recipes, versions, ingredients. Recipes are restaurant
 * wide (head office), so writing needs tenant scope.
 */
@Controller('recipes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipeBookController {
  constructor(private readonly service: RecipeBookService) {}

  @Get()
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  list(@Query() query: ListRecipesQueryDto): Promise<RecipeListRow[]> {
    return this.service.list(query);
  }

  /*
   * Inventory items for the ingredient picker (prep products flagged).
   */
  @Get('ingredient-options')
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  ingredientOptions(
    @Query() query: IngredientOptionsQueryDto,
  ): Promise<IngredientOption[]> {
    return this.service.ingredientOptions(query.search);
  }

  @Post()
  @RequirePermission('rcp.recipe.create', { scope: 'tenant' })
  create(
    @Body() dto: CreateRecipeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeDetail> {
    return this.service.create(dto, user.claims.sub);
  }

  @Get(':id')
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<RecipeDetail> {
    return this.service.get(id);
  }

  @Patch(':id')
  @RequirePermission('rcp.recipe.update', { scope: 'tenant' })
  rename(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRecipeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeDetail> {
    return this.service.rename(id, dto, user.claims.sub);
  }

  @Post(':id/archive')
  @RequirePermission('rcp.recipe.update', { scope: 'tenant' })
  archive(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeDetail> {
    return this.service.archive(id, user.claims.sub);
  }

  /* ------------------------------ versions ------------------------ */

  @Get(':id/versions')
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  versions(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<(RecipeVersion & { yield_uom_code: string })[]> {
    return this.service.versions(id);
  }

  @Post(':id/versions')
  @RequirePermission('rcp.recipe.update', { scope: 'tenant' })
  newVersion(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<VersionDetail> {
    return this.service.newVersion(id, user.claims.sub);
  }

  @Get(':id/versions/:versionId')
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  version(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
  ): Promise<VersionDetail> {
    return this.service.version(id, versionId);
  }

  @Patch(':id/versions/:versionId')
  @RequirePermission('rcp.recipe.update', { scope: 'tenant' })
  updateVersion(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Body() dto: UpdateVersionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<VersionDetail> {
    return this.service.updateVersion(id, versionId, dto, user.claims.sub);
  }

  @Delete(':id/versions/:versionId')
  @RequirePermission('rcp.recipe.update', { scope: 'tenant' })
  deleteVersion(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
  ): Promise<RecipeDetail> {
    return this.service.deleteVersion(id, versionId);
  }

  /* ------------------------------ ingredients --------------------- */

  @Post(':id/versions/:versionId/ingredients')
  @RequirePermission('rcp.recipe.update', { scope: 'tenant' })
  addIngredient(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Body() dto: IngredientDto,
  ): Promise<VersionDetail> {
    return this.service.addIngredient(id, versionId, dto);
  }

  @Patch(':id/versions/:versionId/ingredients/:ingredientId')
  @RequirePermission('rcp.recipe.update', { scope: 'tenant' })
  updateIngredient(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Param('ingredientId', ParseUUIDPipe) ingredientId: string,
    @Body() dto: UpdateIngredientDto,
  ): Promise<VersionDetail> {
    return this.service.updateIngredient(id, versionId, ingredientId, dto);
  }

  @Delete(':id/versions/:versionId/ingredients/:ingredientId')
  @RequirePermission('rcp.recipe.update', { scope: 'tenant' })
  removeIngredient(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Param('ingredientId', ParseUUIDPipe) ingredientId: string,
  ): Promise<VersionDetail> {
    return this.service.removeIngredient(id, versionId, ingredientId);
  }
}
