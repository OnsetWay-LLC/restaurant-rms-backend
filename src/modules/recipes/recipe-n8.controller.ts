import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  ExportQueryDto,
  ImportQueryDto,
  ImportRecipesBodyDto,
  MatrixQueryDto,
  SetItemAllergenDataDto,
  SetRecipeAllergensDto,
  SetRecipeNutritionDto,
} from './dto/recipe-n8.dto';
import { RecipeAllergensService } from './recipe-allergens.service';
import type {
  AllergenMatrix,
  ItemAllergenData,
  RecipeAllergenView,
  RecipeNutritionView,
} from './recipe-allergens.service';
import { RecipeIoService } from './recipe-io.service';
import type {
  RecipeExportResult,
  RecipeImportResult,
} from './recipe-io.service';

/* registered BEFORE RecipeBookController so these static paths win over recipes/:id */
@Controller('recipes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipeN8Controller {
  constructor(
    private readonly allergens: RecipeAllergensService,
    private readonly io: RecipeIoService,
  ) {}

  @Get('allergen-matrix')
  @RequirePermission('rcp.allergen.view', { scope: 'any' })
  matrix(@Query() query: MatrixQueryDto): Promise<AllergenMatrix> {
    return this.allergens.matrix(query);
  }

  @Get('item-allergen-data')
  @RequirePermission('rcp.allergen.view', { scope: 'any' })
  itemData(@Query('search') search?: string): Promise<ItemAllergenData[]> {
    return this.allergens.itemData(search);
  }

  @Put('item-allergen-data/:itemId')
  @RequirePermission('rcp.allergen.manage', { scope: 'any' })
  setItemData(
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: SetItemAllergenDataDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ItemAllergenData> {
    return this.allergens.setItemData(itemId, dto, user.claims.sub);
  }

  @Get('export')
  @RequirePermission('rcp.recipe.export', { scope: 'any' })
  export(@Query() query: ExportQueryDto): Promise<RecipeExportResult> {
    return this.io.export(query);
  }

  @Post('import')
  @RequirePermission('rcp.recipe.import', { scope: 'tenant' })
  import(
    @Body() body: ImportRecipesBodyDto,
    @Query() query: ImportQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeImportResult> {
    return this.io.import(
      body.format,
      body.content,
      query.dry_run === 'true',
      user.claims.sub,
    );
  }

  @Get(':id/allergens')
  @RequirePermission('rcp.allergen.view', { scope: 'any' })
  getAllergens(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('version_id') versionId?: string,
  ): Promise<RecipeAllergenView> {
    return this.allergens.allergens(id, versionId);
  }

  @Put(':id/allergens')
  @RequirePermission('rcp.allergen.manage', { scope: 'any' })
  setAllergens(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetRecipeAllergensDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeAllergenView> {
    return this.allergens.setAllergens(id, dto, user.claims.sub);
  }

  @Post(':id/allergens/actions/apply-to-menu')
  @RequirePermission('rcp.allergen.manage', { scope: 'any' })
  apply(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ menu_item_id: string; allergens: string[] }> {
    return this.allergens.applyToMenu(id);
  }

  @Get(':id/nutrition')
  @RequirePermission('rcp.allergen.view', { scope: 'any' })
  getNutrition(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('version_id') versionId?: string,
  ): Promise<RecipeNutritionView> {
    return this.allergens.nutrition(id, versionId);
  }

  @Put(':id/nutrition')
  @RequirePermission('rcp.allergen.manage', { scope: 'any' })
  setNutrition(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetRecipeNutritionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeNutritionView> {
    return this.allergens.setNutrition(id, dto, user.claims.sub);
  }
}
