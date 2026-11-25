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
  Res,
  UseGuards,
} from '@nestjs/common';

import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { AllocatePaymentDto } from './dto/allocate-payment.dto';
import {
  CreateSupplierPaymentDto,
  PayInvoiceDto,
} from './dto/create-supplier-payment.dto';
import { ListSupplierPaymentsQueryDto } from './dto/list-supplier-payments-query.dto';
import { VoidSupplierPaymentDto } from './dto/void-supplier-payment.dto';
import { IdempotencyService } from '../common/idempotency.service';
import { SupplierPaymentsService } from './supplier-payments.service';
import type {
  PaginatedSupplierPayments,
  SupplierPaymentView,
} from './supplier-payments.types';

/*
 * PUR — supplier payments (payment voucher + allocation to invoices).
 * Routes live under both purchasing/payments and purchasing/invoices/:id.
 */
@Controller('purchasing')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SupplierPaymentsController {
  constructor(
    private readonly payments: SupplierPaymentsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get('payments')
  @RequirePermission('pur.invoice.view', { scope: 'any' })
  list(
    @Query() query: ListSupplierPaymentsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PaginatedSupplierPayments> {
    return this.payments.list(query, scope);
  }

  @Post('payments')
  @RequirePermission('pur.payment.create', { scope: 'any' })
  async create(
    @Body() dto: CreateSupplierPaymentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<SupplierPaymentView> {
    const outcome = await this.idempotency.executeRequired(
      idempotencyKey,
      'pur_payment',
      user.claims.sub,
      dto,
      () => this.payments.create(dto, user, scope),
    );

    res.setHeader('Idempotency-Replayed', outcome.replayed ? 'true' : 'false');

    return outcome.result;
  }

  @Post('payments/:voucherId/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.payment.void', { scope: 'any' })
  async void(
    @Param('voucherId', ParseUUIDPipe) voucherId: string,
    @Body() dto: VoidSupplierPaymentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<SupplierPaymentView> {
    const outcome = await this.idempotency.execute(
      idempotencyKey,
      `pur_void:${voucherId}`,
      user.claims.sub,
      dto,
      () => this.payments.void(voucherId, dto.reason, user, scope),
    );

    if (idempotencyKey)
      res.setHeader(
        'Idempotency-Replayed',
        outcome.replayed ? 'true' : 'false',
      );

    return outcome.result;
  }

  @Post('invoices/:id/payments')
  @RequirePermission('pur.payment.create', { scope: 'any' })
  async payInvoice(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PayInvoiceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<SupplierPaymentView> {
    const outcome = await this.idempotency.executeRequired(
      idempotencyKey,
      `pur_pay_invoice:${id}`,
      user.claims.sub,
      dto,
      () => this.payments.payInvoice(id, dto, user, scope),
    );

    res.setHeader('Idempotency-Replayed', outcome.replayed ? 'true' : 'false');

    return outcome.result;
  }

  @Post('invoices/:id/allocate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.payment.create', { scope: 'any' })
  async allocate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AllocatePaymentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<SupplierPaymentView> {
    const outcome = await this.idempotency.execute(
      idempotencyKey,
      `pur_allocate:${id}`,
      user.claims.sub,
      dto,
      () => this.payments.allocate(id, dto, user.claims.sub, scope),
    );

    if (idempotencyKey)
      res.setHeader(
        'Idempotency-Replayed',
        outcome.replayed ? 'true' : 'false',
      );

    return outcome.result;
  }
}
