import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { DataScope } from '../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  CompareVersionsQueryDto,
  RecipeHistoryQueryDto,
} from './dto/history.dto';
import { RecipeHistoryService } from './recipe-history.service';
import type { RecipeHistory, VersionComparison } from './recipe-history.types';

/*
 * RCP B-4b — recipe change log (FR-RCP-010, temporary) and version
 * comparison. Registered before RecipeBookController so
 * /recipes/:id/versions/compare is not read as /versions/:versionId.
 */
@Controller('recipes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipeHistoryController {
  constructor(private readonly service: RecipeHistoryService) {}

  @Get(':id/audit-trail')
  @RequirePermission('rcp.recipe_audit.view', { scope: 'any' })
  history(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: RecipeHistoryQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<RecipeHistory> {
    return this.service.history(id, query, scope);
  }

  /*
   * For the approver too (recipe.view): what changed between two versions.
   */
  @Get(':id/versions/compare')
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  compare(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CompareVersionsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<VersionComparison> {
    return this.service.compare(id, query, scope);
  }
}
