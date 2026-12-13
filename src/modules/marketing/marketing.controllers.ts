import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { AutomationsService } from './automations/automations.service';
import { BudgetsService } from './campaigns/budgets.service';
import { CampaignsService } from './campaigns/campaigns.service';
import { ConsentsService } from './consents/consents.service';
import {
  ActivateAutomationDto,
  CancelCampaignDto,
  CreateAutomationDto,
  CreateBudgetDto,
  CreateCampaignDto,
  CreateProviderConfigDto,
  CreateSuppressionDto,
  CreateTemplateDto,
  ImportSuppressionsDto,
  LiftSuppressionDto,
  ListBudgetsQueryDto,
  ListCampaignsQueryDto,
  ListEnrollmentsQueryDto,
  ListMessagesQueryDto,
  ListSuppressionsQueryDto,
  ListTemplatesQueryDto,
  PageQueryDto,
  RecomputeAttributionDto,
  RecordConsentDto,
  RoiReportQueryDto,
  ScheduleCampaignDto,
  SendTestDto,
  SpendReportQueryDto,
  TemplatePreviewDto,
  TopupCreditDto,
  UpdateAutomationDto,
  UpdateBudgetDto,
  UpdateCampaignDto,
  UpdateMktSettingsDto,
  UpdateProviderConfigDto,
  UpdateTemplateDto,
  WithdrawConsentQueryDto,
} from './dto/marketing.dto';
import { CHANNELS } from './marketing.constants';
import type { MessageChannel } from './marketing.constants';
import { ProviderConfigsService } from './providers/provider-configs.service';
import { ReportsService } from './reports/reports.service';
import { DispatcherService } from './sending/dispatcher.service';
import { MktSettingsService } from './settings/settings.service';
import { SuppressionsService } from './suppressions/suppressions.service';
import { TemplatesService } from './templates/templates.service';

/* launching needs a client-generated key (8-100 chars) so a double click is harmless */
function requireKey(key: string | undefined): string {
  if (!key || key.length < 8 || key.length > 100) {
    throw new BadRequestException({
      code: 'IDEMPOTENCY_KEY_INVALID',
      message: 'The Idempotency-Key header (8 to 100 characters) is required.',
    });
  }

  return key;
}

function parseChannel(value: string): MessageChannel {
  const found = CHANNELS.find((c) => c === value);

  if (!found) {
    throw new BadRequestException({
      code: 'MKT_CHANNEL_INVALID',
      message: 'The channel must be sms, whatsapp, email or push.',
    });
  }

  return found;
}

/* ------------------------------- settings ------------------------------- */

@Controller('marketing')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MktSettingsController {
  constructor(private readonly settings: MktSettingsService) {}

  @Get('settings')
  @RequirePermission('marketing.settings.view', { scope: 'any' })
  get() {
    return this.settings.get();
  }

  @Patch('settings')
  @RequirePermission('marketing.settings.manage', { scope: 'any' })
  update(
    @Body() dto: UpdateMktSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.settings.update(dto, user);
  }

  @Get('send-windows')
  @RequirePermission('marketing.settings.view', { scope: 'any' })
  windows() {
    return this.settings.windows();
  }
}

/* ------------------------------- providers ------------------------------- */

@Controller('marketing/providers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ProvidersController {
  constructor(private readonly providers: ProviderConfigsService) {}

  @Get()
  @RequirePermission('marketing.provider.manage', { scope: 'any' })
  list() {
    return this.providers.list();
  }

  @Post()
  @RequirePermission('marketing.provider.manage', { scope: 'any' })
  create(
    @Body() dto: CreateProviderConfigDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.providers.create(dto, user);
  }

  @Patch(':id')
  @RequirePermission('marketing.provider.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProviderConfigDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.providers.update(id, dto, user);
  }

  @Post(':id/activate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.provider.manage', { scope: 'any' })
  activate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.providers.activate(id, user);
  }

  @Post(':id/credit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.provider.manage', { scope: 'any' })
  credit(@Param('id', ParseUUIDPipe) id: string, @Body() dto: TopupCreditDto) {
    return this.providers.topupCredit(id, dto.amount);
  }
}

/* ------------------------------- templates ------------------------------- */

@Controller('marketing/templates')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TemplatesController {
  constructor(private readonly templates: TemplatesService) {}

  @Get()
  @RequirePermission('marketing.template.view', { scope: 'any' })
  list(@Query() query: ListTemplatesQueryDto) {
    return this.templates.list(query);
  }

  @Post()
  @RequirePermission('marketing.template.manage', { scope: 'any' })
  create(
    @Body() dto: CreateTemplateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.templates.create(dto, user);
  }

  @Get(':id')
  @RequirePermission('marketing.template.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.templates.get(id);
  }

  @Patch(':id')
  @RequirePermission('marketing.template.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateTemplateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.templates.update(id, dto, user);
  }

  @Post(':id/preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.template.view', { scope: 'any' })
  preview(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TemplatePreviewDto,
  ) {
    return this.templates.preview(id, dto);
  }
}

/* ------------------------------- consents ------------------------------- */

@Controller('marketing/consents')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ConsentsController {
  constructor(private readonly consents: ConsentsService) {}

  @Post()
  @RequirePermission('marketing.consent.manage', { scope: 'any' })
  record(
    @Body() dto: RecordConsentDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.consents.record(dto, user);
  }

  @Get(':customerId')
  @RequirePermission('marketing.consent.view', { scope: 'any' })
  state(@Param('customerId', ParseUUIDPipe) customerId: string) {
    return this.consents.state(customerId);
  }

  @Get(':customerId/history')
  @RequirePermission('marketing.consent.view', { scope: 'any' })
  history(@Param('customerId', ParseUUIDPipe) customerId: string) {
    return this.consents.history(customerId);
  }

  @Delete(':customerId/:channel')
  @RequirePermission('marketing.consent.manage', { scope: 'any' })
  withdraw(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Param('channel') channel: string,
    @Query() query: WithdrawConsentQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.consents.withdrawByStaff(
      customerId,
      parseChannel(channel),
      query.source,
      query.reason,
      user,
    );
  }
}

/* ------------------------------ suppressions ------------------------------ */

@Controller('marketing/suppressions')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SuppressionsController {
  constructor(private readonly suppressions: SuppressionsService) {}

  @Post()
  @RequirePermission('marketing.suppression.manage', { scope: 'any' })
  add(
    @Body() dto: CreateSuppressionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.suppressions.add(dto, user);
  }

  @Post('import')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.suppression.manage', { scope: 'any' })
  importCsv(
    @Body() dto: ImportSuppressionsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.suppressions.importCsv(dto, user);
  }

  @Get('export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @RequirePermission('marketing.suppression.view', { scope: 'any' })
  exportCsv(@Query() query: ListSuppressionsQueryDto) {
    return this.suppressions.exportCsv(query);
  }

  @Get()
  @RequirePermission('marketing.suppression.view', { scope: 'any' })
  list(@Query() query: ListSuppressionsQueryDto) {
    return this.suppressions.list(query);
  }

  @Delete(':id')
  @RequirePermission('marketing.suppression.remove', { scope: 'any' })
  lift(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LiftSuppressionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.suppressions.lift(id, dto, user);
  }
}

/* ------------------------------- campaigns ------------------------------- */

@Controller('marketing')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CampaignsController {
  constructor(
    private readonly campaigns: CampaignsService,
    private readonly reports: ReportsService,
    private readonly dispatcher: DispatcherService,
  ) {}

  @Get('reports/roi')
  @RequirePermission('marketing.analytics.view_margin', { scope: 'any' })
  roi(
    @Query() query: RoiReportQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.reports.roi(query, user);
  }

  @Post('dispatch/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.campaign.launch', { scope: 'any' })
  runNow() {
    return this.dispatcher.runCycle();
  }

  @Post('campaigns')
  @RequirePermission('marketing.campaign.create', { scope: 'any' })
  create(
    @Body() dto: CreateCampaignDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.campaigns.create(dto, user);
  }

  @Get('campaigns')
  @RequirePermission('marketing.campaign.view', { scope: 'any' })
  list(@Query() query: ListCampaignsQueryDto) {
    return this.campaigns.list(query);
  }

  @Get('campaigns/:id')
  @RequirePermission('marketing.campaign.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.get(id);
  }

  @Patch('campaigns/:id')
  @RequirePermission('marketing.campaign.create', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCampaignDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.campaigns.update(id, dto, user);
  }

  @Delete('campaigns/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('marketing.campaign.create', { scope: 'any' })
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.remove(id);
  }

  @Post('campaigns/:id/preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.campaign.create', { scope: 'any' })
  preview(@Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.preview(id);
  }

  @Post('campaigns/:id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.campaign.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.campaigns.approve(id, user.claims.sub);
  }

  @Post('campaigns/:id/actions/send-test')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.campaign.create', { scope: 'any' })
  sendTest(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SendTestDto) {
    return this.campaigns.sendTest(id, dto.to, dto.locale);
  }

  @Post('campaigns/:id/launch')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.campaign.launch', { scope: 'any' })
  launch(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.campaigns.launch(id, requireKey(key), user);
  }

  @Post('campaigns/:id/schedule')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.campaign.launch', { scope: 'any' })
  schedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ScheduleCampaignDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.campaigns.schedule(id, dto, user);
  }

  @Get('campaigns/:id/schedule-preview')
  @RequirePermission('marketing.campaign.launch', { scope: 'any' })
  schedulePreview(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('scheduled_at') scheduledAt: string | undefined,
  ) {
    const at = scheduledAt ? new Date(scheduledAt) : new Date();

    if (Number.isNaN(at.getTime())) {
      throw new BadRequestException({
        code: 'MKT_DATE_INVALID',
        message: 'scheduled_at must be an ISO date-time.',
      });
    }

    return this.campaigns.scheduleEvaluate(id, at);
  }

  @Post('campaigns/:id/pause')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.campaign.launch', { scope: 'any' })
  pause(@Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.pause(id, 'manual');
  }

  @Post('campaigns/:id/resume')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.campaign.launch', { scope: 'any' })
  resume(@Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.resume(id);
  }

  @Post('campaigns/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.campaign.cancel', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelCampaignDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.campaigns.cancel(id, dto.reason, user);
  }

  @Get('campaigns/:id/messages')
  @RequirePermission('marketing.campaign.view', { scope: 'any' })
  messages(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListMessagesQueryDto,
  ) {
    return this.campaigns.messages(id, query);
  }

  @Get('campaigns/:id/performance')
  @RequirePermission('marketing.analytics.view', { scope: 'any' })
  performance(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.reports.performance(id, user);
  }

  @Get('campaigns/:id/attributions')
  @RequirePermission('marketing.analytics.view_margin', { scope: 'any' })
  attributions(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PageQueryDto,
  ) {
    return this.reports.attributions(id, query.page ?? 1, query.limit ?? 50);
  }

  @Post('campaigns/:id/recompute-attribution')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.analytics.view_margin', { scope: 'any' })
  recompute(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecomputeAttributionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.reports.recompute(
      id,
      dto.attribution_window_days,
      user.claims.sub,
    );
  }
}

/* ------------------------------ automations ------------------------------ */

@Controller('marketing/automations')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class AutomationsController {
  constructor(private readonly automations: AutomationsService) {}

  @Get()
  @RequirePermission('marketing.automation.view', { scope: 'any' })
  list() {
    return this.automations.list();
  }

  @Post()
  @RequirePermission('marketing.automation.manage', { scope: 'any' })
  create(
    @Body() dto: CreateAutomationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.automations.create(dto, user);
  }

  @Get(':id')
  @RequirePermission('marketing.automation.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.automations.get(id);
  }

  @Patch(':id')
  @RequirePermission('marketing.automation.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAutomationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.automations.update(id, dto, user);
  }

  @Patch(':id/activate')
  @RequirePermission('marketing.automation.activate', { scope: 'any' })
  activate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ActivateAutomationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.automations.setActive(id, dto.active, user);
  }

  @Get(':id/enrollments')
  @RequirePermission('marketing.automation.view', { scope: 'any' })
  enrollments(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListEnrollmentsQueryDto,
  ) {
    return this.automations.enrollments(id, query);
  }

  @Post(':id/simulate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.automation.manage', { scope: 'any' })
  simulate(@Param('id', ParseUUIDPipe) id: string) {
    return this.automations.simulate(id);
  }

  /* runs the trigger evaluation now instead of waiting for the 15-minute job */
  @Post(':id/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.automation.activate', { scope: 'any' })
  async run(@Param('id', ParseUUIDPipe) id: string) {
    const a = await this.automations.get(id);

    return this.automations.evaluate(a, false);
  }
}

/* -------------------------------- budgets -------------------------------- */

@Controller('marketing')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class BudgetsController {
  constructor(private readonly budgets: BudgetsService) {}

  @Post('budgets')
  @RequirePermission('marketing.budget.manage', { scope: 'any' })
  create(
    @Body() dto: CreateBudgetDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.budgets.create(dto, user);
  }

  @Get('budgets')
  @RequirePermission('marketing.budget.manage', { scope: 'any' })
  list(@Query() query: ListBudgetsQueryDto) {
    return this.budgets.list(query.period);
  }

  @Patch('budgets/:id')
  @RequirePermission('marketing.budget.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateBudgetDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.budgets.update(id, dto.limit_amount, user);
  }

  @Get('spend-report')
  @RequirePermission('marketing.budget.manage', { scope: 'any' })
  spend(@Query() query: SpendReportQueryDto) {
    return this.budgets.spendReport(query);
  }
}
