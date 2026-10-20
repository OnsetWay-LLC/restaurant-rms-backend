import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  CreateProductionDto,
  ListProductionQueryDto,
  ProductionPreviewQueryDto,
  ReverseProductionDto,
} from './dto/production.dto';
import { RecipeProductionService } from './recipe-production.service';
import type {
  ProductionDetail,
  ProductionList,
  ProductionPreview,
} from './recipe-production.types';

/*
 * RCP B-4a — prep batch production. Registered before
 * RecipeBookController so /recipes/production is not read as
 * /recipes/:id.
 */
@Controller('recipes/production')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipeProductionController {
  constructor(private readonly service: RecipeProductionService) {}

  @Get('preview')
  @RequirePermission('rcp.production.create', { scope: 'any' })
  preview(
    @Query() query: ProductionPreviewQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ProductionPreview> {
    return this.service.preview(query, scope);
  }

  @Get()
  @RequirePermission('rcp.production.view', { scope: 'any' })
  list(
    @Query() query: ListProductionQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ProductionList> {
    return this.service.list(query, scope);
  }

  @Get(':id')
  @RequirePermission('rcp.production.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ProductionDetail> {
    return this.service.get(id, scope);
  }

  /*
   * Idempotency-Key is optional: the same key returns the batch already
   * made instead of preparing a second one.
   */
  /*
   * 3.5 — body { reason }.
   */
  @Post(':id/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rcp.production.create', { scope: 'any' })
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseProductionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ProductionDetail> {
    return this.service.reverse(id, dto, scope, user.claims.sub);
  }

  @Post()
  @RequirePermission('rcp.production.create', { scope: 'any' })
  create(
    @Body() dto: CreateProductionDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ProductionDetail> {
    return this.service.create(dto, idempotencyKey, scope, user.claims.sub);
  }
}
