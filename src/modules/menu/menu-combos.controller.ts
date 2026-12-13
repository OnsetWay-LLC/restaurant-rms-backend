import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ImageUploadInterceptor } from '../../common/uploads/image-upload.interceptor';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  BranchMenuQueryDto,
  ComboSlotDto,
  ComboSlotItemDto,
  CreateComboDto,
  ListCombosQueryDto,
  RemoveChoiceQueryDto,
  UpdateComboChoiceDto,
  UpdateComboDto,
  UpdateComboSlotDto,
} from './dto/combo.dto';
import { ReorderDto } from './dto/category.dto';
import { AddBarcodeDto, ScanQueryDto } from './dto/item.dto';
import {
  AvailabilityScheduleDto,
  BranchPriceDto,
  CurrencyPriceDto,
  EffectivePriceQueryDto,
  PriceDto,
  ScheduleQueryDto,
  TaxGroupDto,
} from './dto/menu-config.dto';

import { MenuAvailabilityService } from './menu-availability.service';
import type { ScheduleView } from './menu-availability.service';
import { MenuBranchService } from './menu-branch.service';
import { MenuChangedInterceptor } from './menu-changed.interceptor';
import { MenuCombosRepository } from './menu-combos.repository';
import { MenuCombosService } from './menu-combos.service';
import type { BranchMenu, ComboDetail } from './menu-combos.types';
import type {
  EffectivePrice,
  ItemPrices,
  ItemTaxGroups,
} from './menu-config.types';
import { MAX_MENU_IMAGE_SIZE } from './menu-image-storage';
import { MenuItemsService } from './menu-items.service';
import { MenuPricingService } from './menu-pricing.service';
import { MenuScanService } from './menu-scan.service';
import type { MenuScanInfo } from './menu-scan.service';
import type { MenuItemDetail, UploadedImage } from './menu.types';

const IMAGE_UPLOAD = ImageUploadInterceptor(MAX_MENU_IMAGE_SIZE);

/*
 * MNU part A-3 — combos and the branch menu.
 */
@Controller('menu')
@UseGuards(JwtAuthGuard, PermissionGuard)
@UseInterceptors(MenuChangedInterceptor)
export class MenuCombosController {
  constructor(
    private readonly combosService: MenuCombosService,
    private readonly branchService: MenuBranchService,
    private readonly availabilityService: MenuAvailabilityService,
    private readonly itemsService: MenuItemsService,
    private readonly combosRepository: MenuCombosRepository,
    private readonly scanService: MenuScanService,
    private readonly pricingService: MenuPricingService,
  ) {}

  /*
   * 2.15 — one barcode scan finds an item or a combo.
   * X4 — `scan` carries everything the POS needs (prices / tax group per
   * channel, 86 state, allergens, category, image) when branch_id is sent.
   */
  @Get('lookup')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  async lookup(@Query() query: ScanQueryDto): Promise<
    | {
        type: 'item';
        item: MenuItemDetail;
        combo: null;
        scan: MenuScanInfo;
      }
    | {
        type: 'combo';
        item: null;
        combo: ComboDetail;
        scan: MenuScanInfo;
      }
  > {
    const barcode = query.barcode.trim();
    const comboId = await this.combosRepository.findComboIdByBarcode(barcode);

    if (comboId) {
      const combo = await this.combosService.get(comboId);

      return {
        type: 'combo',
        item: null,
        combo,
        scan: await this.scanService.forCombo(
          combo,
          query.branch_id,
          query.channel,
        ),
      };
    }

    let item: MenuItemDetail;

    try {
      item = await this.itemsService.lookup(barcode);
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw new NotFoundException({
          code: 'BARCODE_NOT_FOUND',
          message: 'No item or combo has this barcode.',
        });
      }
      throw error;
    }

    return {
      type: 'item',
      item,
      combo: null,
      scan: await this.scanService.forItem(
        item,
        query.branch_id,
        query.channel,
      ),
    };
  }

  @Patch('combos/reorder')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  reorder(
    @Body() dto: ReorderDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ updated: number }> {
    return this.combosService.reorder(dto, user.claims.sub);
  }

  @Post('combos/:id/image')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  @UseInterceptors(IMAGE_UPLOAD)
  setImage(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: UploadedImage | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.setImage(id, file, user.claims.sub);
  }

  @Delete('combos/:id/image')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  removeImage(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.removeImage(id, user.claims.sub);
  }

  @Post('combos/:id/barcodes')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  addBarcode(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddBarcodeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.addBarcode(id, dto, user.claims.sub);
  }

  @Delete('combos/:id/barcodes/:barcodeId')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  removeBarcode(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('barcodeId', ParseUUIDPipe) barcodeId: string,
  ): Promise<ComboDetail> {
    return this.combosService.removeBarcode(id, barcodeId);
  }

  /* ------------------------------ combo prices -------------------- */

  @Get('combos/:id/prices')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  prices(@Param('id', ParseUUIDPipe) id: string): Promise<ItemPrices> {
    return this.combosService.prices(id);
  }

  @Get('combos/:id/effective-price')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  async effectivePrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: EffectivePriceQueryDto,
  ): Promise<EffectivePrice> {
    const combo = await this.combosService.get(id);

    return this.pricingService.comboEffectivePrice(
      combo,
      query.branch_id,
      query.channel,
    );
  }

  @Get('combos/:id/price-history')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  async priceHistory(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('branch_id', new ParseUUIDPipe({ optional: true }))
    branchId?: string,
    @Query('channel') channel?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    await this.combosService.get(id);

    return this.pricingService.priceHistory(
      id,
      {
        branch_id: branchId,
        channel,
        from,
        to,
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
      },
      'combo',
    );
  }

  @Put('combos/:id/prices/:channel')
  @RequirePermission('mnu.price.configure', { scope: 'tenant' })
  setChannelPrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('channel') channel: string,
    @Body() dto: PriceDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ItemPrices> {
    return this.combosService.setChannelPrice(
      id,
      channel,
      dto.price,
      user.claims.sub,
    );
  }

  @Delete('combos/:id/prices/:channel')
  @RequirePermission('mnu.price.configure', { scope: 'tenant' })
  removeChannelPrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('channel') channel: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ItemPrices> {
    return this.combosService.setChannelPrice(
      id,
      channel,
      null,
      user.claims.sub,
    );
  }

  @Put('combos/:id/branch-prices/:branchId')
  @RequirePermission('mnu.price.configure', { scope: 'any' })
  setBranchPrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: BranchPriceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ItemPrices> {
    return this.combosService.setBranchPrice(
      id,
      branchId,
      dto.channel,
      dto.price,
      user.claims.sub,
      scope,
    );
  }

  @Delete('combos/:id/branch-prices/:branchId/:channel')
  @RequirePermission('mnu.price.configure', { scope: 'any' })
  removeBranchPrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Param('channel') channel: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ItemPrices> {
    return this.combosService.setBranchPrice(
      id,
      branchId,
      channel,
      null,
      user.claims.sub,
      scope,
    );
  }

  @Put('combos/:id/currency-prices/:currency')
  @RequirePermission('mnu.price.configure', { scope: 'tenant' })
  setCurrencyPrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('currency') currency: string,
    @Body() dto: CurrencyPriceDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.setCurrencyPrice(
      id,
      currency,
      dto.price,
      user.claims.sub,
    );
  }

  @Delete('combos/:id/currency-prices/:currency')
  @RequirePermission('mnu.price.configure', { scope: 'tenant' })
  removeCurrencyPrice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('currency') currency: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.setCurrencyPrice(
      id,
      currency,
      null,
      user.claims.sub,
    );
  }

  @Get('combos/:id/tax-groups')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  taxGroups(@Param('id', ParseUUIDPipe) id: string): Promise<ItemTaxGroups> {
    return this.combosService.taxGroupsOf(id);
  }

  @Put('combos/:id/tax-groups/:channel')
  @RequirePermission('mnu.item.configure_tax', { scope: 'tenant' })
  setTaxGroup(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('channel') channel: string,
    @Body() dto: TaxGroupDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ItemTaxGroups> {
    return this.combosService.setTaxGroup(
      id,
      channel,
      dto.tax_group_code,
      user.claims.sub,
    );
  }

  @Delete('combos/:id/tax-groups/:channel')
  @RequirePermission('mnu.item.configure_tax', { scope: 'tenant' })
  removeTaxGroup(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('channel') channel: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ItemTaxGroups> {
    return this.combosService.setTaxGroup(id, channel, null, user.claims.sub);
  }

  @Get('combos/:id/availability-schedule')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  schedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ScheduleQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ScheduleView> {
    return this.availabilityService.schedule(
      id,
      query.branch_id,
      'combo',
      scope,
    );
  }

  @Put('combos/:id/availability-schedule')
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
      'combo',
      scope,
    );
  }

  /* ------------------------------ combos -------------------------- */

  @Get('combos')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  list(@Query() query: ListCombosQueryDto): Promise<ComboDetail[]> {
    return this.combosService.list(query);
  }

  @Get('combos/:id')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<ComboDetail> {
    return this.combosService.get(id);
  }

  @Post('combos')
  @RequirePermission('mnu.combo.create', { scope: 'tenant' })
  create(
    @Body() dto: CreateComboDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.create(dto, user.claims.sub);
  }

  @Patch('combos/:id')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateComboDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.update(id, dto, user.claims.sub);
  }

  @Post('combos/:id/slots')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  addSlot(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ComboSlotDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.addSlot(id, dto, user.claims.sub);
  }

  @Patch('combos/:id/slots/:slotId')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  updateSlot(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('slotId', ParseUUIDPipe) slotId: string,
    @Body() dto: UpdateComboSlotDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.updateSlot(id, slotId, dto, user.claims.sub);
  }

  @Delete('combos/:id/slots/:slotId')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  removeSlot(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('slotId', ParseUUIDPipe) slotId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.removeSlot(id, slotId, user.claims.sub);
  }

  @Post('combos/:id/slots/:slotId/items')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  addSlotItem(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('slotId', ParseUUIDPipe) slotId: string,
    @Body() dto: ComboSlotItemDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.addSlotItem(id, slotId, dto, user.claims.sub);
  }

  @Delete('combos/:id/slots/:slotId/items/:itemId')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  removeSlotItem(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('slotId', ParseUUIDPipe) slotId: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Query() query: RemoveChoiceQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.removeSlotItem(
      id,
      slotId,
      itemId,
      user.claims.sub,
      query.choice_id,
    );
  }

  /* E6: change a choice (price / extra price / presets / order) without deleting it */
  @Patch('combos/:id/slots/:slotId/choices/:choiceId')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  updateChoice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('slotId', ParseUUIDPipe) slotId: string,
    @Param('choiceId') choiceId: string,
    @Body() dto: UpdateComboChoiceDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.updateChoice(
      id,
      slotId,
      choiceId,
      dto,
      user.claims.sub,
    );
  }

  /* ------------------------------ branch menu --------------------- */

  @Get('branch-menu')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  branchMenu(
    @Query() query: BranchMenuQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<BranchMenu> {
    return this.branchService.build(
      query.branch_id,
      query.channel,
      query.include_unavailable === 'true',
      scope,
    );
  }
}
