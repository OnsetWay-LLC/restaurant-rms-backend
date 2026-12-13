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
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import {
  CreateVipTierDto,
  SetVipDiscountPolicyDto,
  UpdateVipTierDto,
  VipHistoryQueryDto,
  VipOverrideDto,
} from '../dto/vip.dto';

import { VipService } from './vip.service';

/*
 * FR-CRM-002 / FR-CRM-003 — VIP tiers, discount policies and the manual
 * override. Registered before CustomersController so "vip-tiers" is not
 * read as a customer id.
 */
@Controller('customers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class VipController {
  constructor(private readonly vip: VipService) {}

  @Get('vip-tiers')
  @RequirePermission('crm.vip.view', { scope: 'any' })
  listTiers(@Query('include_inactive') includeInactive?: string) {
    return this.vip.listTiers(includeInactive === 'true');
  }

  @Post('vip-tiers')
  @RequirePermission('crm.vip.configure', { scope: 'tenant' })
  createTier(
    @Body() dto: CreateVipTierDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.vip.createTier(dto, user);
  }

  @Patch('vip-tiers/:tierId')
  @RequirePermission('crm.vip.configure', { scope: 'tenant' })
  updateTier(
    @Param('tierId', ParseUUIDPipe) tierId: string,
    @Body() dto: UpdateVipTierDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.vip.updateTier(tierId, dto, user);
  }

  @Delete('vip-tiers/:tierId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('crm.vip.configure', { scope: 'tenant' })
  deleteTier(
    @Param('tierId', ParseUUIDPipe) tierId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<void> {
    return this.vip.deleteTier(tierId, user);
  }

  @Put('vip-tiers/:tierId/discount-policy')
  @RequirePermission('crm.vip.configure', { scope: 'tenant' })
  setPolicy(
    @Param('tierId', ParseUUIDPipe) tierId: string,
    @Body() dto: SetVipDiscountPolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.vip.setPolicy(tierId, dto, user);
  }

  @Delete('vip-tiers/:tierId/discount-policy')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('crm.vip.configure', { scope: 'tenant' })
  removePolicy(
    @Param('tierId', ParseUUIDPipe) tierId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<void> {
    return this.vip.removePolicy(tierId, user);
  }

  @Get(':customerId/vip-status')
  @RequirePermission('crm.vip.view', { scope: 'any' })
  status(@Param('customerId', ParseUUIDPipe) customerId: string) {
    return this.vip.status(customerId);
  }

  @Get(':customerId/vip-status/history')
  @RequirePermission('crm.vip.view', { scope: 'any' })
  history(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query() query: VipHistoryQueryDto,
  ) {
    return this.vip.history(customerId, query);
  }

  @Post(':customerId/vip-status/actions/override')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('crm.vip.override', { scope: 'any' })
  override(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: VipOverrideDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.vip.override(customerId, dto, user);
  }
}
