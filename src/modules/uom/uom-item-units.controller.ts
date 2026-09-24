import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
  Patch,
} from '@nestjs/common';

import { IsInt, IsOptional, Max, Min } from 'class-validator';

import { Type } from 'class-transformer';

import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';

import { CreateItemUnitLinkDto } from './dto/create-item-unit-link.dto';
import { ReviseItemUnitFactorDto } from './dto/revise-item-unit-factor.dto';
import { SetItemBaseUnitDto } from './dto/set-item-base-unit.dto';
import { SetItemDefaultUnitsDto } from './dto/set-item-default-units.dto';

import { UomItemUnitsService } from './uom-item-units.service';

import type {
  UomItemDefaultUnits,
  UomItemUnit,
  UomItemUnitHierarchyResult,
  UomItemUnitHistoryResult,
  UomItemUnitListResult,
  UomItemUnitRevisionResult,
} from './uom-item-units.types';
import { UpdateItemUnitDisplaySettingsDto } from './dto/update-item-unit-display-settings.dto';
class ListItemUnitsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

@Controller('units-of-measure/items')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class UomItemUnitsController {
  constructor(private readonly uomItemUnitsService: UomItemUnitsService) {}

  @Put(':itemId/base-unit')
  @RequirePermission('uom.item-unit.configure', {
    scope: 'tenant',
  })
  setBaseUnit(
    @Param('itemId', new ParseUUIDPipe())
    itemId: string,

    @Body()
    dto: SetItemBaseUnitDto,
  ): Promise<UomItemUnit> {
    return this.uomItemUnitsService.setBaseUnit(itemId, dto);
  }

  @Get(':itemId/units')
  @RequirePermission('uom.item-unit.view', {
    scope: 'tenant',
  })
  getItemUnits(
    @Param('itemId', new ParseUUIDPipe())
    itemId: string,

    @Query()
    query: ListItemUnitsQueryDto,
  ): Promise<UomItemUnitListResult> {
    return this.uomItemUnitsService.getItemUnits(
      itemId,
      query.page ?? 1,
      query.limit ?? 20,
    );
  }

  @Post(':itemId/units')
  @RequirePermission('uom.item-unit.configure', {
    scope: 'tenant',
  })
  addAlternativeUnit(
    @Param('itemId', new ParseUUIDPipe())
    itemId: string,

    @Body()
    dto: CreateItemUnitLinkDto,
  ): Promise<UomItemUnit> {
    return this.uomItemUnitsService.addAlternativeUnit(itemId, dto);
  }

  @Get(':itemId/default-units')
  @RequirePermission('uom.item-unit.configure', {
    scope: 'tenant',
  })
  getDefaultUnits(
    @Param('itemId', new ParseUUIDPipe())
    itemId: string,
  ): Promise<UomItemDefaultUnits> {
    return this.uomItemUnitsService.getDefaultUnits(itemId);
  }

  @Put(':itemId/default-units')
  @RequirePermission('uom.item-unit.configure', {
    scope: 'tenant',
  })
  setDefaultUnits(
    @Param('itemId', new ParseUUIDPipe())
    itemId: string,

    @Body()
    dto: SetItemDefaultUnitsDto,
  ): Promise<UomItemDefaultUnits> {
    return this.uomItemUnitsService.setDefaultUnits(itemId, dto);
  }

  @Get(':itemId/units/hierarchy')
  @RequirePermission('uom.item-unit.configure', {
    scope: 'tenant',
  })
  getHierarchy(
    @Param('itemId', new ParseUUIDPipe())
    itemId: string,
  ): Promise<UomItemUnitHierarchyResult> {
    return this.uomItemUnitsService.getHierarchy(itemId);
  }

  /*
   * FR-UOM-008
   * Revise conversion factor.
   *
   * If unused:
   * updates current row.
   *
   * If historically used:
   * closes current version and
   * creates a new one.
   */
  @Post(':itemId/units/:unitLinkId/actions/revise-factor')
  @HttpCode(200)
  @RequirePermission('uom.item-unit.configure', {
    scope: 'tenant',
  })
  reviseFactor(
    @Param('itemId', new ParseUUIDPipe())
    itemId: string,

    @Param('unitLinkId', new ParseUUIDPipe())
    unitLinkId: string,

    @Body()
    dto: ReviseItemUnitFactorDto,
  ): Promise<UomItemUnitRevisionResult> {
    return this.uomItemUnitsService.reviseFactor(itemId, unitLinkId, dto);
  }

  /*
   * FR-UOM-008
   * Full factor revision history.
   */
  @Get(':itemId/units/:unitLinkId/history')
  @RequirePermission('uom.item-unit.configure', {
    scope: 'tenant',
  })
  getFactorHistory(
    @Param('itemId', new ParseUUIDPipe())
    itemId: string,

    @Param('unitLinkId', new ParseUUIDPipe())
    unitLinkId: string,

    @Query()
    query: ListItemUnitsQueryDto,
  ): Promise<UomItemUnitHistoryResult> {
    return this.uomItemUnitsService.getFactorHistory(
      itemId,
      unitLinkId,
      query.page ?? 1,
      query.limit ?? 20,
    );
  }
  @Patch(':itemId/units/:unitLinkId/display-settings')
  @RequirePermission('uom.item-unit.configure', {
    scope: 'tenant',
  })
  updateDisplaySettings(
    @Param('itemId', new ParseUUIDPipe())
    itemId: string,

    @Param('unitLinkId', new ParseUUIDPipe())
    unitLinkId: string,

    @Body()
    dto: UpdateItemUnitDisplaySettingsDto,
  ): Promise<UomItemUnit> {
    return this.uomItemUnitsService.updateDisplaySettings(
      itemId,
      unitLinkId,
      dto,
    );
  }
}
