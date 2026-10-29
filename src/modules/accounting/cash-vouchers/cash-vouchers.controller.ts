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

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CashVouchersService } from './cash-vouchers.service';
import type {
  CashVoucherView,
  PaginatedCashVouchers,
} from './cash-vouchers.types';
import { CreateCashVoucherDto } from './dto/create-cash-voucher.dto';
import { ListCashVouchersQueryDto } from './dto/list-cash-vouchers-query.dto';
import { VoidCashVoucherDto } from './dto/void-cash-voucher.dto';

/*
 * Checklist item #7 — receipt / payment vouchers (the book is checked
 * in the service, ACC-ENT).
 */
@Controller('accounting/cash-vouchers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CashVouchersController {
  constructor(private readonly cashVouchers: CashVouchersService) {}

  @Get()
  @RequirePermission('acc.cash-voucher.view', { scope: 'any' })
  list(
    @Query() query: ListCashVouchersQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<PaginatedCashVouchers> {
    return this.cashVouchers.list(query, currentUser);
  }

  @Get(':id')
  @RequirePermission('acc.cash-voucher.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<CashVoucherView> {
    return this.cashVouchers.get(id, currentUser);
  }

  @Post()
  @RequirePermission('acc.cash-voucher.create', { scope: 'any' })
  create(
    @Body() dto: CreateCashVoucherDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<CashVoucherView> {
    return this.cashVouchers.create(dto, currentUser);
  }

  @Post(':id/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.cash-voucher.void', { scope: 'any' })
  void(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidCashVoucherDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<CashVoucherView> {
    return this.cashVouchers.void(id, dto, currentUser);
  }
}
