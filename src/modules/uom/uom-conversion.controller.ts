import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';

import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';

import { ConvertUomDto } from './dto/convert-uom.dto';

import { UomConversionService } from './uom-conversion.service';

import type { UomConversionResult } from './uom-conversion.types';

@Controller('units-of-measure')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class UomConversionController {
  constructor(private readonly uomConversionService: UomConversionService) {}

  @Post('convert')
  @HttpCode(200)
  @RequirePermission('uom.convert.view', {
    scope: 'tenant',
  })
  convert(
    @Body()
    dto: ConvertUomDto,
  ): Promise<UomConversionResult> {
    return this.uomConversionService.convert(dto);
  }
}
