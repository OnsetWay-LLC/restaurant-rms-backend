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

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  ConvertSuggestionsDto,
  CreateRecurringDto,
  ListIntercompanyQueryDto,
  ListPendingVariancesQueryDto,
  ListSuggestionsQueryDto,
  SettleIntercompanyDto,
  UpdateRecurringDto,
  UpdateTrfSettingsDto,
  UpsertPricingPolicyDto,
} from './dto/trf-wave.dto';
import { TrfEscalationService } from './trf-escalation.service';
import { TrfPricingService } from './trf-pricing.service';
import { TrfRecurringService } from './trf-recurring.service';
import { TrfSettingsService } from './trf-settings.service';
import { TrfSuggestionsService } from './trf-suggestions.service';
import type {
  EscalationRunResult,
  IntercompanyReport,
  PendingVarianceRow,
  PricingPolicy,
  RecurringRunResult,
  RecurringTransfer,
  SuggestionConvertResult,
  SuggestionGenerateResult,
  TransferSuggestion,
  TrfSettings,
} from './trf-wave.types';

/*
 * W4_TRF_WHS — approval rules, escalation, transfer pricing, Due-To /
 * Due-From, recurring transfers and reorder suggestions. All routes are
 * new (no existing transfer route changes).
 */
@Controller('transfers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TrfWaveController {
  constructor(
    private readonly settings: TrfSettingsService,
    private readonly pricing: TrfPricingService,
    private readonly escalation: TrfEscalationService,
    private readonly recurring: TrfRecurringService,
    private readonly suggestions: TrfSuggestionsService,
  ) {}

  /* ---------- settings (FR-TRF-004 / 005 / 016) ---------- */

  @Get('settings')
  @RequirePermission('trf.settings.view', { scope: 'tenant' })
  getSettings(): Promise<TrfSettings> {
    return this.settings.get();
  }

  @Patch('settings')
  @RequirePermission('trf.settings.configure', { scope: 'tenant' })
  updateSettings(
    @Body() dto: UpdateTrfSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TrfSettings> {
    return this.settings.update(dto, user.claims.sub);
  }

  /* ---------- escalation (FR-TRF-016) ---------- */

  @Get('pending-variances')
  @RequirePermission('trf.pending_variance.view', { scope: 'any' })
  pendingVariances(
    @Query() query: ListPendingVariancesQueryDto,
  ): Promise<PendingVarianceRow[]> {
    return this.escalation.listPending(query.branch_id);
  }

  @Post('escalations/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('trf.settings.configure', { scope: 'tenant' })
  runEscalation(): Promise<EscalationRunResult> {
    return this.escalation.run();
  }

  /* ---------- pricing + Due-To / Due-From (FR-TRF-017 / 018 / 019) ---------- */

  @Get('pricing-policy')
  @RequirePermission('trf.pricing_policy.view', { scope: 'tenant' })
  listPricing(): Promise<PricingPolicy[]> {
    return this.pricing.listPolicies();
  }

  @Put('pricing-policy')
  @RequirePermission('trf.pricing_policy.configure', { scope: 'tenant' })
  upsertPricing(
    @Body() dto: UpsertPricingPolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PricingPolicy> {
    return this.pricing.upsertPolicy(dto, user.claims.sub);
  }

  @Delete('pricing-policy/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('trf.pricing_policy.configure', { scope: 'tenant' })
  deletePricing(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    return this.pricing.deletePolicy(id);
  }

  @Get('intercompany')
  @RequirePermission('trf.intercompany.view', { scope: 'tenant' })
  intercompany(
    @Query() query: ListIntercompanyQueryDto,
  ): Promise<IntercompanyReport> {
    return this.pricing.report(query);
  }

  @Post('intercompany/:id/settle')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('trf.intercompany.settle', { scope: 'tenant' })
  settleIntercompany(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SettleIntercompanyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<void> {
    return this.pricing.settle(id, dto.note, user.claims.sub);
  }

  /* ---------- recurring (FR-TRF-025) ---------- */

  @Get('recurring')
  @RequirePermission('trf.recurring.view', { scope: 'tenant' })
  listRecurring(): Promise<RecurringTransfer[]> {
    return this.recurring.list();
  }

  @Post('recurring')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('trf.recurring.manage', { scope: 'tenant' })
  createRecurring(
    @Body() dto: CreateRecurringDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecurringTransfer> {
    return this.recurring.create(dto, user.claims.sub);
  }

  @Patch('recurring/:id')
  @RequirePermission('trf.recurring.manage', { scope: 'tenant' })
  updateRecurring(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRecurringDto,
  ): Promise<RecurringTransfer> {
    return this.recurring.update(id, dto);
  }

  @Delete('recurring/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('trf.recurring.manage', { scope: 'tenant' })
  removeRecurring(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    return this.recurring.remove(id);
  }

  @Post('recurring/:id/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('trf.recurring.manage', { scope: 'tenant' })
  runRecurring(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<RecurringRunResult> {
    return this.recurring.runNow(id);
  }

  /* ---------- reorder suggestions (FR-TRF-028) ---------- */

  @Get('suggestions')
  @RequirePermission('trf.suggestion.view', { scope: 'any' })
  listSuggestions(
    @Query() query: ListSuggestionsQueryDto,
  ): Promise<TransferSuggestion[]> {
    return this.suggestions.list(query);
  }

  @Post('suggestions/generate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('trf.suggestion.manage', { scope: 'any' })
  generateSuggestions(): Promise<SuggestionGenerateResult> {
    return this.suggestions.generate();
  }

  @Post('suggestions/convert')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('trf.suggestion.manage', { scope: 'any' })
  convertSuggestions(
    @Body() dto: ConvertSuggestionsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SuggestionConvertResult> {
    return this.suggestions.convert(dto.suggestion_ids, user.claims.sub, scope);
  }

  @Post('suggestions/:id/dismiss')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('trf.suggestion.manage', { scope: 'any' })
  dismissSuggestion(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<void> {
    return this.suggestions.dismiss(id, user.claims.sub);
  }
}
