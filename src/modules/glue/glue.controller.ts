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
  Put,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { SetBranchCostCenterDto, UpdateGlueSettingsDto } from './dto/glue.dto';
import { GlueSettingsService } from './glue-settings.service';
import { GlueStatusService } from './glue-status.service';

@Controller('glue')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class GlueController {
  constructor(
    private readonly settings: GlueSettingsService,
    private readonly status: GlueStatusService,
  ) {}

  @Get('settings')
  @RequirePermission('glue.settings.view', { scope: 'any' })
  getSettings() {
    return this.settings.get(true);
  }

  @Patch('settings')
  @RequirePermission('glue.settings.manage', { scope: 'any' })
  updateSettings(
    @Body() dto: UpdateGlueSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.settings.update(dto, user.claims.sub);
  }

  @Get('status')
  @RequirePermission('glue.settings.view', { scope: 'any' })
  getStatus() {
    return this.status.status();
  }

  @Get('module-codes')
  @RequirePermission('glue.settings.view', { scope: 'any' })
  moduleCodes() {
    return this.status.moduleCodes();
  }

  @Post('cost-centers/resync')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('glue.settings.manage', { scope: 'any' })
  resync() {
    return this.status.resyncCostCenters();
  }

  @Get('branch-cost-centers')
  @RequirePermission('glue.settings.view', { scope: 'any' })
  listBranchCostCenters() {
    return this.status.listBranchCostCenters();
  }

  @Put('branch-cost-centers/:branch_id')
  @RequirePermission('glue.settings.manage', { scope: 'any' })
  setBranchCostCenter(
    @Param('branch_id', ParseUUIDPipe) branchId: string,
    @Body() dto: SetBranchCostCenterDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.status.setBranchCostCenter(
      branchId,
      dto.cost_center_id,
      user.claims.sub,
    );
  }

  @Delete('branch-cost-centers/:branch_id')
  @RequirePermission('glue.settings.manage', { scope: 'any' })
  clearBranchCostCenter(@Param('branch_id', ParseUUIDPipe) branchId: string) {
    return this.status.clearBranchCostCenter(branchId);
  }
}
