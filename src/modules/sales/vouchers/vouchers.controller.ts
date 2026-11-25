import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { PostReceiptAllocationDto } from '../allocations/allocations.dto';
import { badRequest } from '../common/sal-errors';
import { requireKey, setPageHeaders } from '../common/sal-paging';
import { VoidDocumentDto } from '../invoices/invoices.dto';
import { CHEQUE_ACTIONS } from '../sales.constants';
import type { ChequeAction } from '../sales.constants';

import { PaymentVouchersService } from './payment-vouchers.service';
import { ReceiptVouchersService } from './receipt-vouchers.service';
import { VoucherTypesService } from './voucher-types.service';
import {
  ChequeActionDto,
  CreatePaymentVoucherDto,
  CreateReceiptDto,
  ListVouchersQueryDto,
  UpdateReceiptDto,
  UpsertVoucherTypeDto,
} from './vouchers.dto';

/* FR-SAL-006 — voucher types */
@Controller('sales/voucher-types')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class VoucherTypesController {
  constructor(private readonly types: VoucherTypesService) {}

  @Get()
  @RequirePermission('sal.voucher_type.view', { scope: 'any' })
  list(
    @Query('direction') direction?: string,
    @Query('active_only') activeOnly?: string,
  ) {
    return this.types.list(direction, activeOnly === 'true');
  }

  @Put()
  @RequirePermission('sal.voucher_type.configure', { scope: 'any' })
  upsert(
    @Body() dto: UpsertVoucherTypeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.types.upsert(dto, user);
  }
}

/* FR-SAL-005 — receipt vouchers */
@Controller('sales/receipt-vouchers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReceiptVouchersController {
  constructor(private readonly receipts: ReceiptVouchersService) {}

  @Get()
  @RequirePermission('sal.receipt_voucher.view', { scope: 'any' })
  async list(
    @Query() query: ListVouchersQueryDto,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.receipts.list(query, scope);

    setPageHeaders(res, result);

    return result;
  }

  @Get(':id')
  @RequirePermission('sal.receipt_voucher.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.receipts.get(id, scope);
  }

  @Post()
  @RequirePermission('sal.receipt_voucher.create', { scope: 'any' })
  create(
    @Body() dto: CreateReceiptDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.receipts.create(dto, user, scope);
  }

  @Patch(':id')
  @RequirePermission('sal.receipt_voucher.create', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateReceiptDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.receipts.update(id, dto, user, scope);
  }

  @Post(':id/cancel')
  @RequirePermission('sal.receipt_voucher.create', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.receipts.cancel(id, user, scope);
  }

  @Post(':id/post')
  @RequirePermission('sal.receipt_voucher.post', { scope: 'any' })
  post(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PostReceiptAllocationDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.receipts.post(id, dto, requireKey(key), user, scope);
  }

  @Post(':id/void')
  @RequirePermission('sal.receipt_voucher.void', { scope: 'any' })
  voidVoucher(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidDocumentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.receipts.voidVoucher(id, dto, user, scope);
  }

  @Post(':id/cheque/:action')
  @RequirePermission('sal.cheque.manage', { scope: 'any' })
  cheque(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('action') action: string,
    @Body() dto: ChequeActionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    if (!(CHEQUE_ACTIONS as readonly string[]).includes(action)) {
      throw badRequest('SAL_CHEQUE_ACTION_UNKNOWN', 'Unknown cheque action.', {
        allowed: [...CHEQUE_ACTIONS],
      });
    }

    return this.receipts.chequeAction(
      id,
      action as ChequeAction,
      dto,
      user,
      scope,
    );
  }
}

/* FR-SAL-006 — payment vouchers */
@Controller('sales/payment-vouchers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PaymentVouchersController {
  constructor(private readonly payments: PaymentVouchersService) {}

  @Get()
  @RequirePermission('sal.payment_voucher.view', { scope: 'any' })
  async list(
    @Query() query: ListVouchersQueryDto,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.payments.list(query, scope);

    setPageHeaders(res, result);

    return result;
  }

  @Get(':id')
  @RequirePermission('sal.payment_voucher.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.payments.get(id, scope);
  }

  @Post()
  @RequirePermission('sal.payment_voucher.create', { scope: 'any' })
  create(
    @Body() dto: CreatePaymentVoucherDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.payments.create(dto, user, scope);
  }

  @Post(':id/cancel')
  @RequirePermission('sal.payment_voucher.create', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.payments.cancel(id, user, scope);
  }

  @Post(':id/approve')
  @RequirePermission('sal.payment_voucher.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.payments.approve(id, user, scope);
  }

  @Post(':id/post')
  @RequirePermission('sal.payment_voucher.post', { scope: 'any' })
  post(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.payments.post(id, requireKey(key), user, scope);
  }

  @Post(':id/void')
  @RequirePermission('sal.payment_voucher.void', { scope: 'any' })
  voidVoucher(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidDocumentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.payments.voidVoucher(id, dto, user, scope);
  }
}
