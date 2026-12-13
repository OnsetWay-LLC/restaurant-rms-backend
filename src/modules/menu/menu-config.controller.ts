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
  UseInterceptors,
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
  CurrencyPriceDto,
  PriceDto,
  ScheduleQueryDto,
  SuspendItemDto,
  TaxGroupDto,
} from './dto/menu-config.dto';

import { MenuAvailabilityService } from './menu-availability.service';
import { MenuChangedInterceptor } from './menu-changed.interceptor';
import type { ScheduleView } from './menu-availability.service';
import { MenuChangesService } from './menu-changes.service';
import { MenuConfigRepository } from './menu-config.repository';
import { MenuItemsService } from './menu-items.service';
import { MenuLocaleService } from './menu-locale.service';
import type { MenuSettings } from './menu-locale.service';
import type { MenuItemDetail } from './menu.types';
import type {
  BranchPriceList,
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
@UseInterceptors(MenuChangedInterceptor)
export class MenuConfigController {
  constructor(
    private readonly pricingService: MenuPricingService,
    private readonly availabilityService: MenuAvailabilityService,
    private readonly itemsService: MenuItemsService,
    private readonly locale: MenuLocaleService,
    private readonly changes: MenuChangesService,
    private readonly configRepository: MenuConfigRepository,
  ) {}

  /* ------------------------------ settings ------------------------ */

  /*
   * 0.1 / 0.2 — the menu languages, the restaurant currency and the
   * currencies of the branches; names missing in the first language.
   */
  @Get('settings')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  async settings(): Promise<
    MenuSettings & { missing_primary_names: Record<string, number> }
  > {
    const settings = await this.locale.settings();

    return {
      ...settings,
      missing_primary_names: await this.locale.missingPrimaryNames(
        settings.primary_language,
      ),
    };
  }

  /*
   * 2.17 — screens compare it with what they have and reload the menu
   * when it changed (also pushed as `menu.changed` on the stream).
   */
  @Get('version')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  version(): Promise<{ version: number; changed_at: Date }> {
    return this.changes.version();
  }

  /*
   * 0.2 — active fixed-price items / combos with no price in a currency
   * used by the branches (they are not sold in those branches).
   */
  @Get('missing-prices')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  async missingPrices(): Promise<{
    base_currency: string;
    currencies: string[];
    items: {
      id: string;
      name: string;
      names: object;
      missing_currencies: string[];
    }[];
    combos: {
      id: string;
      name: string;
      names: object;
      missing_currencies: string[];
    }[];
  }> {
    const settings = await this.locale.settings();
    const group = (
      rows: {
        id: string;
        name: string;
        names: object;
        currency_code: string;
      }[],
    ) => {
      const result = new Map<
        string,
        {
          id: string;
          name: string;
          names: object;
          missing_currencies: string[];
        }
      >();

      for (const row of rows) {
        const entry = result.get(row.id) ?? {
          id: row.id,
          name: row.name,
          names: row.names,
          missing_currencies: [],
        };

        entry.missing_currencies.push(row.currency_code);
        result.set(row.id, entry);
      }

      return [...result.values()];
    };

    return {
      base_currency: settings.base_currency,
      currencies: settings.currencies,
      items: group(
        await this.configRepository.listMissingCurrencyPrices(
          'item',
          settings.extra_currencies,
        ),
      ),
      combos: group(
        await this.configRepository.listMissingCurrencyPrices(
          'combo',
          settings.extra_currencies,
        ),
      ),
    };
  }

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

  @Get('items/:id/price-history')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  priceHistory(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('branch_id', new ParseUUIDPipe({ optional: true }))
    branchId?: string,
    @Query('channel') channel?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.pricingService.priceHistory(id, {
      branch_id: branchId,
      channel,
      from,
      to,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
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

  /*
   * 2.13 — every item of a branch with its prices, in one request.
   */
  @Get('branch-prices')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  branchPrices(
    @Query() query: BranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<BranchPriceList> {
    return this.pricingService.branchPrices(query.branch_id, scope);
  }

  /*
   * 0.2 — the price in another branch currency.
   */
  @Put('items/:id/currency-prices/:currency')
  @RequirePermission('mnu.price.configure', { scope: 'tenant' })
  setCurrencyPrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('currency') currency: string,
    @Body() dto: CurrencyPriceDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MenuItemDetail> {
    return this.itemsService.setCurrencyPrice(
      id,
      currency,
      dto.price,
      user.claims.sub,
    );
  }

  @Delete('items/:id/currency-prices/:currency')
  @RequirePermission('mnu.price.configure', { scope: 'tenant' })
  removeCurrencyPrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('currency') currency: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MenuItemDetail> {
    return this.itemsService.setCurrencyPrice(
      id,
      currency,
      null,
      user.claims.sub,
    );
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
    @Query() query: ScheduleQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ScheduleView> {
    return this.availabilityService.schedule(
      id,
      query.branch_id,
      'item',
      scope,
    );
  }

  /*
   * No branch_id = the general schedule (restaurant-wide scope);
   * ?branch_id= = that branch's own schedule.
   */
  @Put('items/:id/availability-schedule')
  @RequirePermission('mnu.item.configure_availability', { scope: 'any' })
  setSchedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ScheduleQueryDto,
    @Body() dto: AvailabilityScheduleDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ScheduleView> {
    return this.availabilityService.setSchedule(
      id,
      dto,
      query.branch_id,
      'item',
      scope,
    );
  }

  /*
   * 2.7 — a category schedule; its items (and combos) without a schedule
   * of their own follow it (sub-categories follow the nearest parent).
   */
  @Get('categories/:id/availability-schedule')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  categorySchedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ScheduleQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ScheduleView> {
    return this.availabilityService.schedule(
      id,
      query.branch_id,
      'category',
      scope,
    );
  }

  @Put('categories/:id/availability-schedule')
  @RequirePermission('mnu.item.configure_availability', { scope: 'any' })
  setCategorySchedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ScheduleQueryDto,
    @Body() dto: AvailabilityScheduleDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ScheduleView> {
    return this.availabilityService.setSchedule(
      id,
      dto,
      query.branch_id,
      'category',
      scope,
    );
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
