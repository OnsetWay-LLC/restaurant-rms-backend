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
import type { DeleteOutcome } from '../../../common/database/hard-delete';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  CreateZoneDto,
  ListZonesQueryDto,
  ResolveZoneDto,
  UpdateZoneDto,
} from './dto/zone.dto';
import { ZonesService } from './zones.service';
import type { ZoneResolution, ZoneView } from './zones.types';

/*
 * FR-DLV-001 — delivery zones of a branch.
 */
@Controller('delivery/zones')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ZonesController {
  constructor(private readonly service: ZonesService) {}

  @Get()
  @RequirePermission('delivery.zone.view', { scope: 'any' })
  list(
    @Query() query: ListZonesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ZoneView[]> {
    return this.service.list(query, scope);
  }

  @Post('resolve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.zone.view', { scope: 'any' })
  resolve(
    @Body() dto: ResolveZoneDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ZoneResolution> {
    return this.service.resolve(dto, scope);
  }

  @Get(':id')
  @RequirePermission('delivery.zone.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ZoneView> {
    return this.service.get(id, scope);
  }

  @Post()
  @RequirePermission('delivery.zone.manage', { scope: 'any' })
  create(
    @Body() dto: CreateZoneDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ZoneView> {
    return this.service.create(dto, scope, user.claims.sub);
  }

  @Patch(':id')
  @RequirePermission('delivery.zone.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateZoneDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ZoneView> {
    return this.service.update(id, dto, scope, user.claims.sub);
  }

  @Delete(':id')
  @RequirePermission('delivery.zone.manage', { scope: 'any' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DeleteOutcome> {
    return this.service.remove(id, scope, user.claims.sub);
  }
}
