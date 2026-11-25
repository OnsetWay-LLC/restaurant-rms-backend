import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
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
import { PosIdempotencyService } from '../common/pos-idempotency.service';

import {
  CreateReturnDto,
  ReturnReportQueryDto,
  UpdateReturnSettingsDto,
} from './dto/returns.dto';
import { ReturnsOrdersService } from './returns-orders.service';
import { ReturnSettingsService } from './returns-settings.service';

/* RET: create a return from an order (the permission / manager PIN rule is checked inside the refund) */
@Controller('pos/orders')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class OrderReturnsController {
  constructor(
    private readonly returns: ReturnsOrdersService,
    private readonly idempotency: PosIdempotencyService,
  ) {}

  @Post(':id/returns')
  @RequirePermission('pos.invoice.view', { scope: 'any' })
  create(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateReturnDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Ip() ip: string,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      'pos.return.create',
      user.claims.sub,
      { id, ...dto },
      () => this.returns.createReturn(id, dto, user, scope, ip),
    );
  }

  @Get(':id/returnable')
  @RequirePermission('pos.invoice.view', { scope: 'any' })
  returnable(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.returns.returnable(id, scope);
  }
}

@Controller('pos/refunds')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RefundEffectsController {
  constructor(private readonly returns: ReturnsOrdersService) {}

  @Get(':id/effects')
  @RequirePermission('pos.invoice.view', { scope: 'any' })
  effects(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.returns.effectsFor(id, scope);
  }

  @Post(':id/effects/retry')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ret.effect.retry', { scope: 'any' })
  retry(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.returns.retryStock(id, user, scope);
  }
}

@Controller('pos/returns')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReturnsAdminController {
  constructor(
    private readonly returns: ReturnsOrdersService,
    private readonly settings: ReturnSettingsService,
  ) {}

  @Get('report')
  @RequirePermission('ret.report.view', { scope: 'any' })
  report(
    @Query() query: ReturnReportQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.returns.report(query, scope);
  }

  @Get('drawer/:cashSessionId')
  @RequirePermission('ret.report.view', { scope: 'any' })
  drawer(
    @Param('cashSessionId', ParseUUIDPipe) cashSessionId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.returns.drawer(cashSessionId, scope);
  }

  @Get('settings/:branchId')
  @RequirePermission('pos.invoice.view', { scope: 'any' })
  getSettings(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.settings.getForUser(branchId, scope);
  }

  @Put('settings/:branchId')
  @RequirePermission('ret.settings.manage', { scope: 'any' })
  updateSettings(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: UpdateReturnSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.settings.update(branchId, dto, user, scope);
  }
}
