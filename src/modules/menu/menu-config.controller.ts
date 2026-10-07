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

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  AvailabilityScheduleDto,
  BranchPriceDto,
  BranchQueryDto,
  EffectivePriceQueryDto,
  ListSuspensionsQueryDto,
  PriceDto,
  SuspendItemDto,
  TaxGroupDto,
} from './dto/menu-config.dto';

import { MenuAvailabilityService } from './menu-availability.service';
import type {
  AvailabilityWindow,
  EffectivePrice,
  ItemAvailability,
  ItemPrices,
  ItemTaxGroups,
  Suspension,
  SuspensionView,
} from './menu-config.types';
import { MenuPricingService } from './menu-pricing.service';

/*
 * MNU part A-2 — prices, tax groups, availability and 86'd.
 */
@Controller('menu')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MenuConfigController {
  constructor(
    private readonly pricingService: MenuPricingService,
    private readonly availabilityService: MenuAvailabilityService,
  ) {}

  /* ------------------------------ prices -------------------------- */

  @Get('items/:id/prices')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  prices(@Param('id', ParseUUIDPipe) id: string): Promise<ItemPrices> {
    return this.pricingService.prices(id);
  }

  @Get('items/:id/effective-price')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  effectivePrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: EffectivePriceQueryDto,
  ): Promise<EffectivePrice> {
    return this.pricingService.effectivePrice(
      id,
      query.branch_id,
      query.channel,
    );
  }

  @Put('items/:id/prices/:channel')
  @RequirePermission('mnu.price.configure', { scope: 'tenant' })
  setChannelPrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('channel') channel: string,
    @Body() dto: PriceDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ItemPrices> {
    return this.pricingService.setChannelPrice(
      id,
      channel,
      dto.price,
      user.claims.sub,
    );
  }

  @Delete('items/:id/prices/:channel')
  @RequirePermission('mnu.price.configure', { scope: 'tenant' })
  removeChannelPrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('channel') channel: string,
  ): Promise<ItemPrices> {
    return this.pricingService.removeChannelPrice(id, channel);
  }

  @Put('items/:id/branch-prices/:branchId')
  @RequirePermission('mnu.price.configure', { scope: 'any' })
  setBranchPrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: BranchPriceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ItemPrices> {
    return this.pricingService.setBranchPrice(
      id,
      branchId,
      dto.channel,
      dto.price,
      user.claims.sub,
      scope,
    );
  }

  @Delete('items/:id/branch-prices/:branchId/:channel')
  @RequirePermission('mnu.price.configure', { scope: 'any' })
  removeBranchPrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Param('channel') channel: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ItemPrices> {
    return this.pricingService.removeBranchPrice(id, branchId, channel, scope);
  }

  /* ------------------------------ tax groups ---------------------- */

  @Get('items/:id/tax-groups')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  taxGroups(@Param('id', ParseUUIDPipe) id: string): Promise<ItemTaxGroups> {
    return this.pricingService.taxGroups(id);
  }

  @Put('items/:id/tax-groups/:channel')
  @RequirePermission('mnu.item.configure_tax', { scope: 'tenant' })
  setTaxGroup(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('channel') channel: string,
    @Body() dto: TaxGroupDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ItemTaxGroups> {
    return this.pricingService.setTaxGroup(
      id,
      channel,
      dto.tax_group_code,
      user.claims.sub,
    );
  }

  @Delete('items/:id/tax-groups/:channel')
  @RequirePermission('mnu.item.configure_tax', { scope: 'tenant' })
  removeTaxGroup(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('channel') channel: string,
  ): Promise<ItemTaxGroups> {
    return this.pricingService.removeTaxGroup(id, channel);
  }

  /* ------------------------------ availability -------------------- */

  @Get('items/:id/availability-schedule')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  schedule(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ item_id: string; windows: AvailabilityWindow[] }> {
    return this.availabilityService.schedule(id);
  }

  @Put('items/:id/availability-schedule')
  @RequirePermission('mnu.item.configure_availability', { scope: 'tenant' })
  setSchedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AvailabilityScheduleDto,
  ): Promise<{ item_id: string; windows: AvailabilityWindow[] }> {
    return this.availabilityService.setSchedule(id, dto);
  }

  @Get('items/:id/availability')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  availability(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: BranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ItemAvailability> {
    return this.availabilityService.availability(id, query.branch_id, scope);
  }

  /* ------------------------------ 86'd ---------------------------- */

  @Get('86')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  suspensions(
    @Query() query: ListSuspensionsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SuspensionView[]> {
    return this.availabilityService.list(query, scope);
  }

  @Post('items/:id/86')
  @RequirePermission('mnu.item.suspend', { scope: 'any' })
  suspend(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SuspendItemDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<Suspension> {
    return this.availabilityService.suspend(id, dto, user.claims.sub, scope);
  }

  @Post('items/:id/86/:recordId/reset')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('mnu.item.suspend', { scope: 'any' })
  reset(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('recordId', ParseUUIDPipe) recordId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<Suspension> {
    return this.availabilityService.reset(id, recordId, user.claims.sub, scope);
  }
}
