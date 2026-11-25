import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { PciGuard } from '../common/pci-guard';
import { PayConfigService } from '../config/pay-config.service';
import {
  CancelIntentDto,
  CaptureIntentDto,
  ConfirmIntentDto,
  CreateIntentDto,
  ListIntentsQueryDto,
  RefundIntentDto,
} from '../dto/pay.dto';

import { PayIntentsService } from './pay-intents.service';

/* FR-PAY-002/011/012/019 — card / online payment attempts */
@Controller('payments/intents')
@UseGuards(JwtAuthGuard, PermissionGuard, PciGuard)
export class PayIntentsController {
  constructor(
    private readonly intents: PayIntentsService,
    private readonly configs: PayConfigService,
  ) {}

  /* what the browser / terminal needs to start the provider SDK (publishable key only) */
  @Get('client-config')
  @RequirePermission('pay.intent.create', { scope: 'any' })
  async clientConfig(@Query('branch_id') branchId?: string) {
    const row = await this.configs.resolveEnabled(branchId ?? null);

    return {
      config_id: row.id,
      provider_code: row.provider_code,
      mode: row.mode,
      publishable_key: row.publishable_key,
      default_currency: row.default_currency,
      capture_method: row.capture_method,
    };
  }

  @Post()
  @RequirePermission('pay.intent.create', { scope: 'any' })
  create(
    @Body() dto: CreateIntentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.intents.create(dto, user.claims.sub, scope);
  }

  @Get()
  @RequirePermission('pay.intent.view', { scope: 'any' })
  list(
    @Query() query: ListIntentsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.intents.list(query, scope);
  }

  @Get(':id')
  @RequirePermission('pay.intent.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.intents.get(id, scope);
  }

  @Post(':id/actions/confirm')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pay.intent.create', { scope: 'any' })
  confirm(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConfirmIntentDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.intents.confirm(id, dto, scope);
  }

  @Post(':id/actions/refresh')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pay.intent.create', { scope: 'any' })
  refresh(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.intents.refresh(id, scope);
  }

  @Post(':id/actions/capture')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pay.intent.manage', { scope: 'any' })
  capture(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CaptureIntentDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.intents.capture(id, dto, scope);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pay.intent.manage', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelIntentDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.intents.cancel(id, dto, scope);
  }

  @Post(':id/refunds')
  @RequirePermission('pay.refund.create', { scope: 'any' })
  refund(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RefundIntentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.intents.refund(id, dto, user.claims.sub, scope);
  }
}
