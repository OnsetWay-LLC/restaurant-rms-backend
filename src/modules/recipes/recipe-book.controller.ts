import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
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
  BranchCopyDto,
  CreateRecipeDto,
  IngredientDto,
  IngredientOptionsQueryDto,
  ListRecipesQueryDto,
  RejectVersionDto,
  UpdateIngredientDto,
  UpdateRecipeDto,
  UpdateVersionDto,
} from './dto/recipe.dto';
import { RecipeBookService } from './recipe-book.service';
import type {
  IngredientOption,
  PendingApprovalView,
  RecipeDetail,
  RecipeListRow,
  RecipeVersion,
  VersionDetail,
} from './recipe-book.types';

/*
 * RCP B-1 — recipes, versions, ingredients, approval, branch copies.
 * Writes use scope 'any': the service allows head-office recipes only
 * with restaurant-wide rcp.recipe.update and a branch copy with
 * rcp.recipe.update on that branch. Approval rights come from the
 * kitchen settings (approver roles), not from a permission code.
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

  /*
   * Versions waiting for approval; can_approve tells the frontend
   * whether to show the approve / reject buttons for this user.
   */
  @Get('pending-approvals')
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  pendingApprovals(
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PendingApprovalView[]> {
    return this.service.pendingApprovals(
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  @Post()
  @RequirePermission('rcp.recipe.create', { scope: 'tenant' })
  create(
    @Body() dto: CreateRecipeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeDetail> {
    return this.service.create(
      dto,
      user.claims.sub,
      user.authorization.assignments,
    );
  }

  @Get(':id')
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeDetail> {
    return this.service.get(id, {
      assignments: user.authorization.assignments,
      userId: user.claims.sub,
    });
  }

  @Patch(':id')
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  rename(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRecipeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeDetail> {
    return this.service.rename(
      id,
      dto,
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  @Post(':id/archive')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  archive(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeDetail> {
    return this.service.archive(
      id,
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  /*
   * 3.2 — archive the branch copy; returns the head-office recipe.
   */
  @Post(':id/revert-to-head-office')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  revertToHeadOffice(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeDetail> {
    return this.service.revertToHeadOffice(
      id,
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  @Post(':id/branch-copies')
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  branchCopy(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: BranchCopyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeDetail> {
    return this.service.branchCopy(
      id,
      dto,
      user.authorization.assignments,
      user.claims.sub,
    );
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
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  newVersion(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<VersionDetail> {
    return this.service.newVersion(
      id,
      user.authorization.assignments,
      user.claims.sub,
    );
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
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  updateVersion(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Body() dto: UpdateVersionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<VersionDetail> {
    return this.service.updateVersion(
      id,
      versionId,
      dto,
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  @Delete(':id/versions/:versionId')
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  deleteVersion(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeDetail> {
    return this.service.deleteVersion(
      id,
      versionId,
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  /* ------------------------------ approval ------------------------ */

  @Post(':id/versions/:versionId/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  submit(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<VersionDetail> {
    return this.service.submit(
      id,
      versionId,
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  @Post(':id/versions/:versionId/withdraw')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  withdraw(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<VersionDetail> {
    return this.service.withdraw(
      id,
      versionId,
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  @Post(':id/versions/:versionId/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeDetail> {
    return this.service.approve(
      id,
      versionId,
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  @Post(':id/versions/:versionId/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Body() dto: RejectVersionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<VersionDetail> {
    return this.service.reject(
      id,
      versionId,
      dto.reason,
      user.authorization.assignments,
      user.claims.sub,
    );
  }

  /* ------------------------------ ingredients --------------------- */

  @Post(':id/versions/:versionId/ingredients')
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  addIngredient(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Body() dto: IngredientDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<VersionDetail> {
    return this.service.addIngredient(
      id,
      versionId,
      dto,
      user.authorization.assignments,
    );
  }

  @Patch(':id/versions/:versionId/ingredients/:ingredientId')
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  updateIngredient(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Param('ingredientId', ParseUUIDPipe) ingredientId: string,
    @Body() dto: UpdateIngredientDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<VersionDetail> {
    return this.service.updateIngredient(
      id,
      versionId,
      ingredientId,
      dto,
      user.authorization.assignments,
    );
  }

  @Delete(':id/versions/:versionId/ingredients/:ingredientId')
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  removeIngredient(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Param('ingredientId', ParseUUIDPipe) ingredientId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<VersionDetail> {
    return this.service.removeIngredient(
      id,
      versionId,
      ingredientId,
      user.authorization.assignments,
    );
  }
}
