import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { DlvAdminService } from './dlv-admin.service';
import { DlvCyclesService } from './dlv-cycles.service';
import { DlvPlatformOrdersService } from './dlv-platform-orders.service';
import { DlvReconciliationService } from './dlv-reconciliation.service';
import { DlvReportsService } from './dlv-reports.service';
import { DlvStatementsService } from './dlv-statements.service';
import {
  AcceptPlatformOrderDto,
  AgingQueryDto,
  AllocatePayoutDto,
  CancelPlatformOrderDto,
  ClassifyResidualDto,
  CreatePayoutDto,
  CreateTemplateDto,
  DecideDisputeDto,
  DisputeProgressDto,
  EscalateDto,
  ImportStatementDto,
  ListCyclesQueryDto,
  ListDisputesQueryDto,
  ListPlatformOrdersQueryDto,
  ListStatementsQueryDto,
  ListTaxInvoicesQueryDto,
  ListWebhookEventsQueryDto,
  ManualPlatformOrderDto,
  ManualStatementDto,
  OpenDisputeDto,
  PlatformStatusDto,
  ReconItemsQueryDto,
  RejectPlatformOrderDto,
  ReportQueryDto,
  ResolveItemDto,
  ReverseDto,
  StatementLinesQueryDto,
  TaxInvoiceResultDto,
} from './dto/ops.dto';

/*
 * FR-DLV-013 — PUBLIC endpoint (no JWT): the platform calls it. The only
 * gate is the HMAC-SHA256 of the raw body, header X-Signature, with the
 * stored webhook secret. Needs `rawBody: true` in NestFactory.create
 * (see NOTES.md); without it the JSON is re-serialised.
 */
@Controller('delivery/webhooks')
export class DlvWebhookController {
  constructor(private readonly platform: DlvPlatformOrdersService) {}

  @Post(':providerId')
  @HttpCode(HttpStatus.OK)
  receive(
    @Param('providerId', ParseUUIDPipe) providerId: string,
    @Body() body: Record<string, unknown>,
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-signature') signature?: string,
    @Headers('x-event-id') eventId?: string,
  ) {
    return this.platform.ingestWebhook(
      providerId,
      req.rawBody,
      body,
      signature,
      eventId,
      req.headers,
    );
  }
}

@Controller('delivery/platform-orders')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DlvPlatformOrdersController {
  constructor(private readonly service: DlvPlatformOrdersService) {}

  @Get()
  @RequirePermission('delivery.provider_order.view', { scope: 'any' })
  list(
    @Query() q: ListPlatformOrdersQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.list(q, scope);
  }

  @Get(':id')
  @RequirePermission('delivery.provider_order.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.get(id, scope);
  }

  @Post()
  @RequirePermission('delivery.provider_order.manage', { scope: 'any' })
  manual(
    @Body() dto: ManualPlatformOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.createManual(dto, user, scope);
  }

  @Post(':id/actions/accept')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.provider_order.manage', { scope: 'any' })
  accept(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AcceptPlatformOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.accept(id, dto, user, scope);
  }

  @Post(':id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.provider_order.manage', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectPlatformOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.reject(id, dto, user, scope);
  }

  @Post(':id/actions/status')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.provider_order.manage', { scope: 'any' })
  status(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PlatformStatusDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.progress(id, dto.to, user, scope);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.provider_order.manage', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelPlatformOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.cancelByStaff(id, dto, user, scope);
  }

  @Post(':id/actions/post-revenue')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.cycle.post', { scope: 'any' })
  revenue(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.retryRevenue(id, user, scope);
  }
}

@Controller('delivery/webhook-events')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DlvWebhookEventsController {
  constructor(private readonly service: DlvPlatformOrdersService) {}

  @Get()
  @RequirePermission('delivery.provider_order.view', { scope: 'any' })
  list(@Query() q: ListWebhookEventsQueryDto) {
    return this.service.listEvents(q);
  }

  @Post(':id/actions/retry')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.provider_order.manage', { scope: 'any' })
  retry(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.retryEvent(id);
  }
}

@Controller('delivery')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DlvStatementsController {
  constructor(
    private readonly service: DlvStatementsService,
    private readonly recon: DlvReconciliationService,
  ) {}

  @Get('statement-templates')
  @RequirePermission('delivery.statement.view', { scope: 'any' })
  templates(@Query('provider_id', ParseUUIDPipe) providerId: string) {
    return this.service.templates(providerId);
  }

  @Post('statement-templates')
  @RequirePermission('delivery.statement.import', { scope: 'any' })
  createTemplate(
    @Body() dto: CreateTemplateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.service.createTemplate(dto, user);
  }

  @Get('statements')
  @RequirePermission('delivery.statement.view', { scope: 'any' })
  list(
    @Query() q: ListStatementsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.list(q, scope);
  }

  @Post('statements/import')
  @RequirePermission('delivery.statement.import', { scope: 'any' })
  importCsv(
    @Body() dto: ImportStatementDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.importCsv(dto, user, scope);
  }

  @Post('statements/manual')
  @RequirePermission('delivery.statement.import', { scope: 'any' })
  importManual(
    @Body() dto: ManualStatementDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.importManual(dto, user, scope);
  }

  @Get('statements/:id')
  @RequirePermission('delivery.statement.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.get(id, scope);
  }

  @Get('statements/:id/lines')
  @RequirePermission('delivery.statement.view', { scope: 'any' })
  lines(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: StatementLinesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.lines(id, q, scope);
  }

  @Post('statements/:id/actions/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.statement.import', { scope: 'any' })
  voidStatement(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.voidStatement(id, scope);
  }

  @Post('statements/:id/actions/reconcile')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.recon.manage', { scope: 'any' })
  reconcile(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.recon.run(id, scope);
  }

  @Get('statements/:id/summary')
  @RequirePermission('delivery.recon.view', { scope: 'any' })
  summary(@Param('id', ParseUUIDPipe) id: string) {
    return this.recon.summary(id);
  }
}

@Controller('delivery')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DlvReconController {
  constructor(private readonly service: DlvReconciliationService) {}

  @Get('recon/summary')
  @RequirePermission('delivery.recon.view', { scope: 'any' })
  summary(
    @Query('provider_id') providerId: string | undefined,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.providerSummary(providerId, scope);
  }

  @Get('recon/items')
  @RequirePermission('delivery.recon.view', { scope: 'any' })
  items(@Query() q: ReconItemsQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.service.items(q, scope);
  }

  @Post('recon/items/:id/actions/resolve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.recon.manage', { scope: 'any' })
  resolve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResolveItemDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.resolve(id, dto, user, scope);
  }

  @Post('recon/items/:id/actions/escalate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.recon.manage', { scope: 'any' })
  escalate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EscalateDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.escalate(id, dto, user, scope);
  }

  @Get('disputes')
  @RequirePermission('delivery.recon.view', { scope: 'any' })
  disputes(@Query() q: ListDisputesQueryDto) {
    return this.service.disputes(q);
  }

  @Post('disputes')
  @RequirePermission('delivery.dispute.manage', { scope: 'any' })
  open(
    @Body() dto: OpenDisputeDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.openDispute(dto, user, scope);
  }

  @Post('disputes/:id/actions/progress')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.dispute.manage', { scope: 'any' })
  progress(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DisputeProgressDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.progressDispute(id, dto, user, scope);
  }

  @Post('disputes/:id/actions/decide')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.dispute.approve', { scope: 'any' })
  decide(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideDisputeDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.decide(id, dto, user, scope);
  }
}

@Controller('delivery')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DlvCyclesController {
  constructor(
    private readonly service: DlvCyclesService,
    private readonly admin: DlvAdminService,
    private readonly reports: DlvReportsService,
  ) {}

  @Get('cycles')
  @RequirePermission('delivery.cycle.view', { scope: 'any' })
  list(@Query() q: ListCyclesQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.service.list(q, scope);
  }

  @Get('cycles/:id')
  @RequirePermission('delivery.cycle.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.get(id, scope);
  }

  @Get('cycles/:id/preview')
  @RequirePermission('delivery.cycle.view', { scope: 'any' })
  preview(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.preview(id, scope);
  }

  @Get('cycles/:id/three-way')
  @RequirePermission('delivery.cycle.view', { scope: 'any' })
  threeWay(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.threeWay(id, scope);
  }

  @Get('cycles/:id/checklist')
  @RequirePermission('delivery.cycle.view', { scope: 'any' })
  checklist(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.checklist(id, scope);
  }

  @Post('cycles/:id/actions/post')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.cycle.post', { scope: 'any' })
  post(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.service.post(id, scope, user, key);
  }

  @Post('cycles/:id/actions/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.cycle.post', { scope: 'any' })
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.service.reverse(id, dto.reason, scope, user);
  }

  @Post('cycles/:id/actions/classify-residual')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.cycle.post', { scope: 'any' })
  residual(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ClassifyResidualDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.service.classifyResidual(id, dto, scope, user);
  }

  @Post('cycles/:id/actions/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.cycle.close', { scope: 'any' })
  close(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.service.close(id, scope, user);
  }

  @Get('payouts')
  @RequirePermission('delivery.cycle.view', { scope: 'any' })
  payouts(@Query('provider_id') providerId?: string) {
    return this.service.payouts(providerId);
  }

  @Post('payouts')
  @RequirePermission('delivery.cycle.post', { scope: 'any' })
  createPayout(
    @Body() dto: CreatePayoutDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.createPayout(dto, user, scope);
  }

  @Post('payouts/:id/allocations')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.cycle.post', { scope: 'any' })
  allocate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AllocatePayoutDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.service.allocate(id, dto, scope, user);
  }

  @Post('allocations/:id/actions/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.cycle.post', { scope: 'any' })
  voidAllocation(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.service.voidAllocation(id, dto.reason, scope, user);
  }

  @Get('reports/aging')
  @RequirePermission('delivery.report.view', { scope: 'any' })
  aging(@Query() q: AgingQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.service.aging(q, scope);
  }

  @Get('reports/sla')
  @RequirePermission('delivery.report.view', { scope: 'any' })
  sla(@Query() q: ReportQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.reports.sla(q, scope);
  }

  @Get('reports/platform-performance')
  @RequirePermission('delivery.report.view', { scope: 'any' })
  performance(
    @Query() q: ReportQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.reports.platformPerformance(q, scope);
  }

  @Get('tax-invoices')
  @RequirePermission('delivery.cycle.view', { scope: 'any' })
  taxInvoices(@Query() q: ListTaxInvoicesQueryDto) {
    return this.admin.taxInvoices(q);
  }

  @Post('tax-invoices/:id/actions/result')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.tax_invoice.manage', { scope: 'any' })
  taxResult(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TaxInvoiceResultDto,
  ) {
    return this.admin.taxInvoiceResult(id, dto);
  }
}
