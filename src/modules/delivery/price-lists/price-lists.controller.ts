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

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  CreatePriceListDto,
  ListPriceListItemsQueryDto,
  ListPriceListsQueryDto,
  OverridePriceDto,
  PublishPriceListDto,
  UpdatePriceListDto,
} from './dto/price-list.dto';
import { PriceListsService } from './price-lists.service';
import type {
  GenerateResult,
  PriceListItemPage,
  PriceListItemView,
  PriceListView,
} from './price-lists.types';

/*
 * FR-DLV-012 — platform price lists (head office).
 */
@Controller('delivery')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PriceListsController {
  constructor(private readonly service: PriceListsService) {}

  @Get('providers/:id/price-lists')
  @RequirePermission('delivery.price_list.view', { scope: 'any' })
  list(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListPriceListsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PriceListView[]> {
    return this.service.list(id, query, scope);
  }

  @Post('providers/:id/price-lists')
  @RequirePermission('delivery.price_list.manage', { scope: 'tenant' })
  create(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreatePriceListDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PriceListView> {
    return this.service.create(id, dto, user.claims.sub);
  }

  @Get('price-lists/:listId')
  @RequirePermission('delivery.price_list.view', { scope: 'any' })
  get(
    @Param('listId', ParseUUIDPipe) listId: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PriceListView> {
    return this.service.get(listId, scope);
  }

  @Patch('price-lists/:listId')
  @RequirePermission('delivery.price_list.manage', { scope: 'tenant' })
  update(
    @Param('listId', ParseUUIDPipe) listId: string,
    @Body() dto: UpdatePriceListDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PriceListView> {
    return this.service.update(listId, dto, user.claims.sub);
  }

  @Delete('price-lists/:listId')
  @RequirePermission('delivery.price_list.manage', { scope: 'tenant' })
  remove(
    @Param('listId', ParseUUIDPipe) listId: string,
  ): Promise<{ deleted: true }> {
    return this.service.remove(listId);
  }

  @Post('price-lists/:listId/generate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.price_list.manage', { scope: 'tenant' })
  generate(
    @Param('listId', ParseUUIDPipe) listId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<GenerateResult> {
    return this.service.generate(listId, user.claims.sub);
  }

  @Get('price-lists/:listId/items')
  @RequirePermission('delivery.price_list.view', { scope: 'any' })
  items(
    @Param('listId', ParseUUIDPipe) listId: string,
    @Query() query: ListPriceListItemsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PriceListItemPage> {
    return this.service.items(listId, query, scope);
  }

  @Patch('price-lists/:listId/items/:rowId')
  @RequirePermission('delivery.price_list.manage', { scope: 'tenant' })
  override(
    @Param('listId', ParseUUIDPipe) listId: string,
    @Param('rowId', ParseUUIDPipe) rowId: string,
    @Body() dto: OverridePriceDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PriceListItemView> {
    return this.service.override(listId, rowId, dto, user.claims.sub);
  }

  @Post('price-lists/:listId/publish')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.price_list.publish', { scope: 'tenant' })
  publish(
    @Param('listId', ParseUUIDPipe) listId: string,
    @Body() dto: PublishPriceListDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PriceListView> {
    return this.service.publish(listId, dto, user.claims.sub);
  }

  @Delete('price-lists/:listId/items/:rowId')
  @RequirePermission('delivery.price_list.manage', { scope: 'tenant' })
  removeRow(
    @Param('listId', ParseUUIDPipe) listId: string,
    @Param('rowId', ParseUUIDPipe) rowId: string,
  ): Promise<{ deleted: true }> {
    return this.service.removeRow(listId, rowId);
  }

  @Post('price-lists/:listId/new-version')
  @RequirePermission('delivery.price_list.manage', { scope: 'tenant' })
  newVersion(
    @Param('listId', ParseUUIDPipe) listId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PriceListView> {
    return this.service.newVersion(listId, user.claims.sub);
  }
}
