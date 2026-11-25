import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  CalculateRunDto,
  ListRunsQueryDto,
  ReverseRunDto,
  SetBranchRateDto,
  UpdateFranchiseSettingsDto,
} from './dto/franchise.dto';
import { FranchiseService } from './franchise.service';

/*
 * FRN - franchise royalty. Setup is tenant-wide (the mother sets it).
 */
@Controller('franchise')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class FranchiseController {
  constructor(private readonly service: FranchiseService) {}

  @Get('settings')
  @RequirePermission('frn.view', { scope: 'tenant' })
  getSettings() {
    return this.service.getSettings();
  }

  @Put('settings')
  @RequirePermission('frn.settings.manage', { scope: 'tenant' })
  updateSettings(
    @Body() dto: UpdateFranchiseSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.service.updateSettings(dto, user.claims.sub);
  }

  @Get('branches/:branchId/rates')
  @RequirePermission('frn.view', { scope: 'tenant' })
  listRates(@Param('branchId', new ParseUUIDPipe()) branchId: string) {
    return this.service.listRates(branchId);
  }

  @Post('branches/:branchId/rates')
  @RequirePermission('frn.settings.manage', { scope: 'tenant' })
  setRate(
    @Param('branchId', new ParseUUIDPipe()) branchId: string,
    @Body() dto: SetBranchRateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.service.setRate(branchId, dto, user.claims.sub);
  }

  @Get('runs')
  @RequirePermission('frn.view', { scope: 'tenant' })
  list(@Query() query: ListRunsQueryDto) {
    return this.service.list(query);
  }

  @Post('runs/calculate')
  @RequirePermission('frn.run.manage', { scope: 'tenant' })
  calculate(
    @Body() dto: CalculateRunDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.service.calculate(dto, user.claims.sub);
  }

  @Get('runs/:id')
  @RequirePermission('frn.view', { scope: 'tenant' })
  get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.service.get(id);
  }

  @Delete('runs/:id')
  @RequirePermission('frn.run.manage', { scope: 'tenant' })
  remove(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.service.remove(id);
  }

  @Post('runs/:id/post')
  @RequirePermission('frn.run.post', { scope: 'tenant' })
  post(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.service.post(id, user.claims.sub);
  }

  @Post('runs/:id/reverse')
  @RequirePermission('frn.run.post', { scope: 'tenant' })
  reverse(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ReverseRunDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.service.reverse(id, dto.reason, user.claims.sub);
  }
}
