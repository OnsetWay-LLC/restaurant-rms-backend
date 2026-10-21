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
  CatalogQueryDto,
  CoverageQueryDto,
  CreateMappingDto,
  ImportCatalogDto,
  ListMappingsQueryDto,
  SuggestMappingsDto,
} from './dto/mapping.dto';
import { MappingsService } from './mappings.service';
import type {
  CatalogEntry,
  CatalogImportResult,
  MappingCoverage,
  MappingSuggestion,
  MenuMappingView,
} from './mappings.types';

/*
 * FR-DLV-015 — platform catalog and menu mapping (head office).
 */
@Controller('delivery')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MappingsController {
  constructor(private readonly service: MappingsService) {}

  @Get('providers/:id/catalog')
  @RequirePermission('delivery.menu_mapping.view', { scope: 'any' })
  catalog(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CatalogQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<CatalogEntry[]> {
    return this.service.catalog(id, query, scope);
  }

  @Put('providers/:id/catalog')
  @RequirePermission('delivery.menu_mapping.manage', { scope: 'tenant' })
  importCatalog(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ImportCatalogDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CatalogImportResult> {
    return this.service.importCatalog(id, dto, user.claims.sub);
  }

  @Post('providers/:id/menu-mappings/suggest')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.menu_mapping.view', { scope: 'any' })
  suggest(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SuggestMappingsDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<MappingSuggestion[]> {
    return this.service.suggest(id, dto, scope);
  }

  @Get('providers/:id/menu-mappings/coverage')
  @RequirePermission('delivery.menu_mapping.view', { scope: 'any' })
  coverage(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CoverageQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<MappingCoverage> {
    return this.service.coverage(id, query, scope);
  }

  @Get('providers/:id/menu-mappings')
  @RequirePermission('delivery.menu_mapping.view', { scope: 'any' })
  list(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListMappingsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<MenuMappingView[]> {
    return this.service.list(id, query, scope);
  }

  @Post('providers/:id/menu-mappings')
  @RequirePermission('delivery.menu_mapping.manage', { scope: 'tenant' })
  create(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateMappingDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MenuMappingView> {
    return this.service.create(id, dto, user.claims.sub);
  }

  @Delete('menu-mappings/:mappingId')
  @RequirePermission('delivery.menu_mapping.manage', { scope: 'tenant' })
  void(
    @Param('mappingId', ParseUUIDPipe) mappingId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MenuMappingView> {
    return this.service.void(mappingId, user.claims.sub);
  }
}
