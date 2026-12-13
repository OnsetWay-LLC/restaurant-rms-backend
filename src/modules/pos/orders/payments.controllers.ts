import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseEnumPipe,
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

import { ChequeReportsService } from './cheque-reports.service';
import {
  BouncedChequesQueryDto,
  ChequeReportQueryDto,
  DueChequesQueryDto,
} from './dto/gaps.dto';
import {
  ChequeActionDto,
  CreatePaymentDto,
  ListChequesQueryDto,
  ListInvoicesQueryDto,
  PreviewRedemptionDto,
  SetCreditLimitDto,
  RevenueClassItemsQueryDto,
  SetRevenueClassDto,
} from './dto/payment.dto';
import { CHEQUE_ACTIONS, ChequesService } from './cheques.service';
import type { ChequeAction } from './cheques.service';
import { CreditService } from './credit.service';
import { InvoicesService } from './invoices.service';
import { PaymentsService } from './payments.service';

/* POS-1c — payments, close and the invoice of an order. */
@Controller('pos/orders')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class OrderPaymentsController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly invoices: InvoicesService,
    private readonly idempotency: PosIdempotencyService,
  ) {}

  @Post(':id/payments')
  @RequirePermission('pos.payment.create', { scope: 'any' })
  pay(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreatePaymentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Ip() ip: string,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      'pos.payment.create',
      user.claims.sub,
      { id, ...dto },
      () => this.payments.pay(id, dto, user, scope, ip),
    );
  }

  /* LOY: what the customer's points are worth now (the till shows it before the payment) */
  @Post(':id/payments/actions/preview-points')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.payment.create', { scope: 'any' })
  previewPoints(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PreviewRedemptionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.payments.previewPoints(id, dto, user, scope);
  }

  @Get(':id/payments')
  @RequirePermission('pos.order.view', { scope: 'any' })
  list(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.payments.list(id, user, scope);
  }

  @Post(':id/actions/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.payment.create', { scope: 'any' })
  close(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.payments.close(id, user, scope);
  }

  @Get(':id/invoice')
  @RequirePermission('pos.invoice.view', { scope: 'any' })
  invoice(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.invoices.getForOrder(id, user, scope);
  }
}

@Controller('pos/invoices')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class InvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @Get()
  @RequirePermission('pos.invoice.view', { scope: 'any' })
  list(
    @Query() query: ListInvoicesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.invoices.list(query, scope);
  }

  @Get(':id')
  @RequirePermission('pos.invoice.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.invoices.get(id, user, scope);
  }
}

@Controller('pos/revenue-classes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RevenueClassesController {
  constructor(private readonly invoices: InvoicesService) {}

  /* B4: the current class of several items; items never set are 'food' */
  @Get('items')
  @RequirePermission('pos.revenue-class.manage', { scope: 'any' })
  listItems(@Query() query: RevenueClassItemsQueryDto) {
    return this.invoices.revenueClassesOf(query.ids.split(','));
  }

  @Put('items/:itemId')
  @RequirePermission('pos.revenue-class.manage', { scope: 'any' })
  set(
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: SetRevenueClassDto,
  ) {
    return this.invoices.setRevenueClass(itemId, dto.revenue_class);
  }
}

/* Cheques taken at the till: the accountant moves them through the lifecycle. */
@Controller('pos/cheques')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ChequesController {
  constructor(
    private readonly cheques: ChequesService,
    private readonly chequeReports: ChequeReportsService,
  ) {}

  /* E5 / E6: static paths come before ":id" */
  @Get('due')
  @RequirePermission('pos.cheque.view', { scope: 'any' })
  due(
    @Query() query: DueChequesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.chequeReports.due(query, user, scope);
  }

  @Get('reports')
  @RequirePermission('pos.cheque.view', { scope: 'any' })
  report(
    @Query() query: ChequeReportQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.chequeReports.report(query, scope);
  }

  @Get('bounced')
  @RequirePermission('pos.cheque.view', { scope: 'any' })
  bounced(
    @Query() query: BouncedChequesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.chequeReports.bounced(query, user, scope);
  }

  @Get()
  @RequirePermission('pos.cheque.view', { scope: 'any' })
  list(
    @Query() query: ListChequesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.cheques.list(query, user, scope);
  }

  @Get(':id')
  @RequirePermission('pos.cheque.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.cheques.get(id, user, scope);
  }

  @Post(':id/actions/:action')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.cheque.manage', { scope: 'any' })
  act(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('action', new ParseEnumPipe(CHEQUE_ACTIONS)) action: ChequeAction,
    @Body() dto: ChequeActionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.cheques.act(id, action, dto, user, scope);
  }
}

/* Credit limit of a customer for sales on account. */
@Controller('pos/credit-limits')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CreditLimitsController {
  constructor(private readonly credit: CreditService) {}

  @Get(':customerId')
  @RequirePermission('pos.credit-limit.manage', { scope: 'any' })
  get(@Param('customerId', ParseUUIDPipe) customerId: string) {
    return this.credit.get(customerId);
  }

  @Put(':customerId')
  @RequirePermission('pos.credit-limit.manage', { scope: 'any' })
  set(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: SetCreditLimitDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.credit.set(customerId, dto, user.claims.sub);
  }
}
