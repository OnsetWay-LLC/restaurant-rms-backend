import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
  UseGuards,
} from '@nestjs/common';

import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';

import { SetItemDensityDto } from './dto/set-item-density.dto';

import { UomItemDensityService } from './uom-item-density.service';

import type {
  SetUomItemDensityResult,
  UomItemDensity,
} from './uom-item-density.types';

@Controller('units-of-measure/items')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class UomItemDensityController {
  constructor(private readonly uomItemDensityService: UomItemDensityService) {}

  @Get(':itemId/density')
  @RequirePermission('uom.item-unit.configure', {
    scope: 'tenant',
  })
  getDensity(
    @Param('itemId', new ParseUUIDPipe())
    itemId: string,
  ): Promise<UomItemDensity> {
    return this.uomItemDensityService.getDensity(itemId);
  }

  @Put(':itemId/density')
  @RequirePermission('uom.item-unit.configure', {
    scope: 'tenant',
  })
  setDensity(
    @Param('itemId', new ParseUUIDPipe())
    itemId: string,

    @Body()
    dto: SetItemDensityDto,
  ): Promise<SetUomItemDensityResult> {
    return this.uomItemDensityService.setDensity(itemId, dto);
  }
}
