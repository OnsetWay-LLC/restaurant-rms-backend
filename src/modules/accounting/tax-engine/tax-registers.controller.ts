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
  CustomsDeclarationDto,
  ListAdjustmentsQueryDto,
  ListCustomsQueryDto,
  TaxAdjustmentDto,
  VoidDto,
} from './dto/tax-customs.dto';
import {
  SetReturnClassesDto,
  SetSpecialTagsDto,
  SpecialGroupDto,
  SpecialRateDto,
  SpecialTagsQueryDto,
  UpdateSpecialGroupDto,
  UpdateTaxSettingsDto,
} from './dto/tax-setup.dto';
import { TaxAdjustmentsService } from './tax-adjustments.service';
import { TaxCustomsService } from './tax-customs.service';
import type { CustomsView } from './tax-customs.service';
import { TaxSetupService } from './tax-setup.service';
import type { ReturnClassesView } from './tax-setup.service';
import type {
  AdjustmentRow,
  ItemSearchRow,
  SpecialGroupRow,
  SpecialRateRow,
} from './tax-engine.repository';

/*
 * The registers the tax return reads: customs declarations (boxes 3, 4, 5
 * and the import boxes of the special tax), tax adjustments (boxes 12, 13)
 * and the setup behind the sales boxes (return classes, special-tax groups
 * and item tags).
 */
@Controller('accounting')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TaxRegistersController {
  constructor(
    private readonly customs: TaxCustomsService,
    private readonly adjustments: TaxAdjustmentsService,
    private readonly setup: TaxSetupService,
  ) {}

  /* ------------------------------ customs ------------------------- */

  @Get('tax-customs')
  @RequirePermission('acc.tax-customs.view', { scope: 'any' })
  listCustoms(
    @Query() query: ListCustomsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<unknown> {
    return this.customs.list(query, user);
  }

  @Get('tax-customs/:id')
  @RequirePermission('acc.tax-customs.view', { scope: 'any' })
  getCustoms(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CustomsView> {
    return this.customs.get(id, user);
  }

  @Post('tax-customs')
  @RequirePermission('acc.tax-customs.manage', { scope: 'any' })
  createCustoms(
    @Body() dto: CustomsDeclarationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CustomsView> {
    return this.customs.create(dto, user);
  }

  @Put('tax-customs/:id')
  @RequirePermission('acc.tax-customs.manage', { scope: 'any' })
  updateCustoms(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CustomsDeclarationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CustomsView> {
    return this.customs.update(id, dto, user);
  }

  @Delete('tax-customs/:id')
  @RequirePermission('acc.tax-customs.manage', { scope: 'any' })
  removeCustoms(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ deleted: true }> {
    return this.customs.remove(id, user);
  }

  @Post('tax-customs/:id/actions/post')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.tax-customs.manage', { scope: 'any' })
  postCustoms(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CustomsView> {
    return this.customs.post(id, user);
  }

  @Post('tax-customs/:id/actions/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.tax-customs.manage', { scope: 'any' })
  voidCustoms(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CustomsView> {
    return this.customs.void(id, dto.reason, user);
  }

  /* ------------------------------ adjustments --------------------- */

  @Get('tax-adjustments')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  listAdjustments(
    @Query() query: ListAdjustmentsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ items: AdjustmentRow[] }> {
    return this.adjustments.list(query, user);
  }

  @Post('tax-adjustments')
  @RequirePermission('acc.tax-adjustment.manage', { scope: 'any' })
  createAdjustment(
    @Body() dto: TaxAdjustmentDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<AdjustmentRow> {
    return this.adjustments.create(dto, user);
  }

  @Post('tax-adjustments/:id/actions/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.tax-adjustment.manage', { scope: 'any' })
  voidAdjustment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<AdjustmentRow> {
    return this.adjustments.void(id, dto.reason, user);
  }

  /* ------------------------------ return classes ------------------ */

  @Get('tax-setup/return-classes')
  @RequirePermission('acc.tax-template.view', { scope: 'any' })
  returnClasses(): Promise<ReturnClassesView> {
    return this.setup.returnClasses();
  }

  @Put('tax-setup/return-classes')
  @RequirePermission('acc.tax-setup.manage', { scope: 'any' })
  setReturnClasses(
    @Body() dto: SetReturnClassesDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ReturnClassesView> {
    return this.setup.setReturnClasses(dto, user);
  }

  /* ------------------------------ special tax --------------------- */

  @Get('tax-setup/special-groups')
  @RequirePermission('acc.tax-template.view', { scope: 'any' })
  listGroups(): ReturnType<TaxSetupService['listGroups']> {
    return this.setup.listGroups();
  }

  @Get('tax-setup/special-groups/:id')
  @RequirePermission('acc.tax-template.view', { scope: 'any' })
  getGroup(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ group: SpecialGroupRow; rates: SpecialRateRow[] }> {
    return this.setup.getGroup(id);
  }

  @Post('tax-setup/special-groups')
  @RequirePermission('acc.tax-setup.manage', { scope: 'any' })
  createGroup(
    @Body() dto: SpecialGroupDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ group: SpecialGroupRow; rates: SpecialRateRow[] }> {
    return this.setup.createGroup(dto, user);
  }

  @Patch('tax-setup/special-groups/:id')
  @RequirePermission('acc.tax-setup.manage', { scope: 'any' })
  updateGroup(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSpecialGroupDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ group: SpecialGroupRow; rates: SpecialRateRow[] }> {
    return this.setup.updateGroup(id, dto, user);
  }

  @Post('tax-setup/special-groups/:id/rates')
  @RequirePermission('acc.tax-setup.manage', { scope: 'any' })
  addGroupRate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SpecialRateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ group: SpecialGroupRow; rates: SpecialRateRow[] }> {
    return this.setup.addRate(id, dto, user);
  }

  @Get('tax-setup/special-tags')
  @RequirePermission('acc.tax-template.view', { scope: 'any' })
  listTags(@Query() query: SpecialTagsQueryDto): Promise<{
    items: ItemSearchRow[];
    total: number;
    page: number;
    page_size: number;
  }> {
    return this.setup.listTags(query);
  }

  @Put('tax-setup/special-tags')
  @RequirePermission('acc.tax-setup.manage', { scope: 'any' })
  setTags(
    @Body() dto: SetSpecialTagsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ updated: number }> {
    return this.setup.setTags(dto, user);
  }

  /* ------------------------------ settings ------------------------ */

  @Get('tax-setup/settings')
  @RequirePermission('acc.tax-template.view', { scope: 'any' })
  settings(): Promise<{ enforce_period_lock: boolean }> {
    return this.setup.settings();
  }

  @Put('tax-setup/settings')
  @RequirePermission('acc.tax-setup.manage', { scope: 'any' })
  updateSettings(
    @Body() dto: UpdateTaxSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ enforce_period_lock: boolean }> {
    return this.setup.updateSettings(dto.enforce_period_lock, user);
  }
}
