import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { IsUUID } from 'class-validator';

import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { KdsRecipesService } from './kds-recipes.service';

class RecipeBookQueryDto {
  @IsUUID()
  branch_id!: string;
}

/*
 * A1 / A2 - the cook reads recipes with `kds.ticket.view` only (no
 * rcp.recipe.view needed). Routes under /kds.
 */
@Controller('kds')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class KdsRecipesController {
  constructor(private readonly recipes: KdsRecipesService) {}

  @Get('items/:id/recipe')
  @RequirePermission('kds.ticket.view', { scope: 'any' })
  forItem(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.recipes.forItem(id, scope);
  }

  @Get('recipe-book')
  @RequirePermission('kds.ticket.view', { scope: 'any' })
  book(
    @Query() query: RecipeBookQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.recipes.book(query.branch_id, scope);
  }

  @Get('recipes/:id')
  @RequirePermission('kds.ticket.view', { scope: 'any' })
  one(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.recipes.one(id, scope);
  }
}
