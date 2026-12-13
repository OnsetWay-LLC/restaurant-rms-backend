import { Body, Controller, Get, Put, Query, UseGuards } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

import type { DataScope } from '../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { DrcBranchInfoService } from './drc-branch-info.service';
import { BranchQueryDto } from './dto/drc-admin.dto';

class PointQueryDto {
  @Type(() => Number) @IsNumber() @Min(-90) @Max(90) latitude!: number;
  @Type(() => Number) @IsNumber() @Min(-180) @Max(180) longitude!: number;
}

class HourDayDto {
  @IsInt() @Min(0) @Max(6) weekday!: number;
  @IsOptional() @IsBoolean() is_closed?: boolean;
  @IsOptional() @IsString() opens_at?: string | null;
  @IsOptional() @IsString() closes_at?: string | null;
}

class SetHoursDto {
  @IsArray()
  @ArrayMaxSize(7)
  @ValidateNested({ each: true })
  @Type(() => HourDayDto)
  days!: HourDayDto[];
}

/* D19 public endpoints (new; the old /public/direct/branches keeps its shape) */
@Controller('public/direct')
export class DrcBranchInfoPublicController {
  constructor(private readonly info: DrcBranchInfoService) {}

  @Get('restaurant')
  restaurant() {
    return this.info.restaurant();
  }

  @Get('branches/details')
  details() {
    return this.info.details();
  }

  @Get('branches/details/nearest')
  nearest(@Query() query: PointQueryDto) {
    return this.info.nearestDetails(query.latitude, query.longitude);
  }
}

/* D19 staff: opening hours of a branch (the address is set with PUT /direct/settings { address }) */
@Controller('direct/branch-hours')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DrcBranchHoursController {
  constructor(private readonly info: DrcBranchInfoService) {}

  @Get()
  @RequirePermission('drc.settings.manage', { scope: 'any' })
  get(@Query() query: BranchQueryDto, @CurrentDataScope() scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);

    return this.info.getHours(query.branch_id);
  }

  @Put()
  @RequirePermission('drc.settings.manage', { scope: 'any' })
  set(
    @Query() query: BranchQueryDto,
    @Body() dto: SetHoursDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    assertBranchInScope(scope, query.branch_id);

    return this.info.setHours(query.branch_id, dto.days);
  }
}
