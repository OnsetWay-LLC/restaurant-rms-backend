import {
  Body,
  Controller,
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

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  AsOfQueryDto,
  CreateBranchRateDto,
  CreateTaxGroupDto,
  CreateTaxRateDto,
  ExemptItemsDto,
  ListOverridesQueryDto,
  ListTaxGroupsQueryDto,
  ListTaxRatesQueryDto,
  TaxAuditQueryDto,
  UpdateBranchTaxConfigDto,
  UpdateChannelGroupDto,
  UpdateTaxGroupDto,
  UpdateTaxSettingsDto,
} from './dto/tax.dto';
import { TaxConfigService } from './tax-config.service';
import { TaxRatesService } from './tax-rates.service';

/*
 * TAX part T-1 — tax setup. Everything is set by the head office
 * (tenant scope) except the branch rate override (branch scope).
 */
@Controller('tax')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TaxController {
  constructor(
    private readonly configService: TaxConfigService,
    private readonly ratesService: TaxRatesService,
  ) {}

  /* ------------------------------ settings ------------------------ */

  @Get('settings')
  @RequirePermission('tax.config.view', { scope: 'tenant' })
  settings() {
    return this.configService.getSettings();
  }

  @Put('settings')
  @RequirePermission('tax.config.configure', { scope: 'tenant' })
  updateSettings(
    @Body() dto: UpdateTaxSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.configService.updateSettings(dto, user.claims.sub);
  }

  @Put('settings/service-charge-exempt-items')
  @RequirePermission('tax.config.configure', { scope: 'tenant' })
  exemptItems(
    @Body() dto: ExemptItemsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.configService.replaceExemptItems(dto, user.claims.sub);
  }

  @Get('setup-status')
  @RequirePermission('tax.config.view', { scope: 'tenant' })
  setupStatus() {
    return this.configService.setupStatus();
  }

  @Get('config-audit')
  @RequirePermission('tax.config.view', { scope: 'tenant' })
  audit(@Query() query: TaxAuditQueryDto) {
    return this.configService.audit(query);
  }

  /* ------------------------------ groups -------------------------- */

  /*
   * Also the drop-down of the menu screens.
   */
  @Get('groups')
  @RequirePermission('tax.config.view', { scope: 'any' })
  groups(@Query() query: ListTaxGroupsQueryDto) {
    return this.ratesService.listGroups(query.include_inactive ?? false);
  }

  @Get('groups/:id')
  @RequirePermission('tax.config.view', { scope: 'tenant' })
  group(@Param('id', ParseUUIDPipe) id: string) {
    return this.ratesService.getGroup(id);
  }

  @Post('groups')
  @RequirePermission('tax.config.configure', { scope: 'tenant' })
  createGroup(
    @Body() dto: CreateTaxGroupDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.ratesService.createGroup(dto, user.claims.sub);
  }

  @Patch('groups/:id')
  @RequirePermission('tax.config.configure', { scope: 'tenant' })
  updateGroup(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateTaxGroupDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.ratesService.updateGroup(id, dto, user.claims.sub);
  }

  /* ------------------------------ head office rates --------------- */

  @Get('rates')
  @RequirePermission('tax.config.view', { scope: 'tenant' })
  rates(@Query() query: ListTaxRatesQueryDto) {
    return this.ratesService.listRates(query);
  }

  @Post('rates')
  @RequirePermission('tax.config.configure', { scope: 'tenant' })
  createRate(
    @Body() dto: CreateTaxRateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.ratesService.createRate(dto, user.claims.sub);
  }

  @Post('rates/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('tax.config.configure', { scope: 'tenant' })
  cancelRate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.ratesService.cancelRate(id, user.claims.sub);
  }

  /*
   * Branches that left the head office rate (decision 4).
   */
  @Get('rate-overrides')
  @RequirePermission('tax.config.view', { scope: 'tenant' })
  overrides(@Query() query: ListOverridesQueryDto) {
    return this.ratesService.listOverrides(query);
  }

  /* ------------------------------ channels ------------------------ */

  @Get('channels')
  @RequirePermission('tax.config.view', { scope: 'tenant' })
  channels() {
    return this.configService.getChannels();
  }

  @Put('channels/:channel')
  @RequirePermission('tax.config.configure', { scope: 'tenant' })
  setChannel(
    @Param('channel') channel: string,
    @Body() dto: UpdateChannelGroupDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.configService.setChannel(channel, dto, user.claims.sub);
  }

  /* ------------------------------ branches ------------------------ */

  @Get('branches')
  @RequirePermission('tax.config.view', { scope: 'tenant' })
  branches() {
    return this.configService.listBranches();
  }

  @Get('branches/:branchId/config')
  @RequirePermission('tax.config.view', { scope: 'branch' })
  branchConfig(@Param('branchId', ParseUUIDPipe) branchId: string) {
    return this.configService.getBranchConfig(branchId);
  }

  @Put('branches/:branchId/config')
  @RequirePermission('tax.config.configure', { scope: 'tenant' })
  updateBranchConfig(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: UpdateBranchTaxConfigDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.configService.updateBranchConfig(
      branchId,
      dto,
      user.claims.sub,
    );
  }

  /*
   * The rates a branch uses: head office rate of its country or its
   * own override.
   */
  @Get('branches/:branchId/rates')
  @RequirePermission('tax.config.view', { scope: 'branch' })
  branchRates(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Query() query: AsOfQueryDto,
  ) {
    return this.ratesService.branchRates(branchId, query.as_of);
  }

  @Get('branches/:branchId/rate-overrides')
  @RequirePermission('tax.config.view', { scope: 'branch' })
  branchOverrides(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Query() query: ListOverridesQueryDto,
  ) {
    return this.ratesService.listOverrides({ ...query, branch_id: branchId });
  }

  @Post('branches/:branchId/rate-overrides')
  @RequirePermission('tax.branch_rate.configure', { scope: 'branch' })
  createOverride(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: CreateBranchRateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.ratesService.createOverride(branchId, dto, user.claims.sub);
  }

  @Post('branches/:branchId/rate-overrides/:id/end')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('tax.branch_rate.configure', { scope: 'branch' })
  endOverride(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.ratesService.endOverride(branchId, id, user.claims.sub);
  }
}
