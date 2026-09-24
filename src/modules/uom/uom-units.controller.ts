import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';

import { CreateUomUnitDto } from './dto/create-uom-unit.dto';
import { ListUomUnitsQueryDto } from './dto/list-uom-units-query.dto';
import { UpdateUomUnitDto } from './dto/update-uom-unit.dto';

import { UomUnitsService } from './uom-units.service';

import type { UomUnit, UomUnitListResult } from './uom-units.types';

@Controller('units-of-measure/units')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class UomUnitsController {
  constructor(private readonly uomUnitsService: UomUnitsService) {}

  @Get()
  @RequirePermission('uom.unit.view', {
    scope: 'tenant',
  })
  getUnits(@Query() query: ListUomUnitsQueryDto): Promise<UomUnitListResult> {
    return this.uomUnitsService.getUnits(query);
  }

  @Post()
  @RequirePermission('uom.unit.create', {
    scope: 'tenant',
  })
  createUnit(@Body() dto: CreateUomUnitDto): Promise<UomUnit> {
    return this.uomUnitsService.createUnit(dto);
  }

  @Patch(':id')
  @RequirePermission('uom.unit.configure', {
    scope: 'tenant',
  })
  updateUnit(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateUomUnitDto,
  ): Promise<UomUnit> {
    return this.uomUnitsService.updateUnit(id, dto);
  }
}
