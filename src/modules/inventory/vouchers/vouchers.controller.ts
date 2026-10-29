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
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CreateVoucherTypeDto } from './dto/create-voucher-type.dto';
import { CreateVoucherDto } from './dto/create-voucher.dto';
import { ListVoucherTypesQueryDto } from './dto/list-voucher-types-query.dto';
import { ListVouchersQueryDto } from './dto/list-vouchers-query.dto';
import { UpdateVoucherTypeDto } from './dto/update-voucher-type.dto';
import { UpdateVoucherDto } from './dto/update-voucher.dto';
import { VoucherReasonDto } from './dto/voucher-reason.dto';

import { ApprovalsService } from '../../approvals/approvals.service';
import {
  ApprovalNoteDto,
  ApprovalReasonDto,
} from '../../approvals/dto/approval-policy.dto';

import { VoucherTypesService } from './voucher-types.service';
import { VouchersService } from './vouchers.service';

import type {
  InventoryVoucherDetail,
  VoucherListResult,
  VoucherType,
} from './vouchers.types';

/*
 * Inventory in / out vouchers and their types (drop-down list).
 * Vouchers follow the warehouse's branch (data scope).
 */
@Controller('inventory')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class VouchersController {
  constructor(
    private readonly voucherTypesService: VoucherTypesService,
    private readonly vouchersService: VouchersService,
  ) {}

  /*
   * ---------- types ----------
   */

  @Get('voucher-types')
  @RequirePermission('inv.voucher.view', { scope: 'any' })
  listTypes(@Query() query: ListVoucherTypesQueryDto): Promise<VoucherType[]> {
    return this.voucherTypesService.listTypes(
      query.direction,
      query.include_inactive ?? false,
    );
  }

  @Post('voucher-types')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('inv.voucher_type.manage', { scope: 'tenant' })
  createType(
    @Body() dto: CreateVoucherTypeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<VoucherType> {
    return this.voucherTypesService.createType(dto, user.claims.sub);
  }

  @Patch('voucher-types/:id')
  @RequirePermission('inv.voucher_type.manage', { scope: 'tenant' })
  updateType(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateVoucherTypeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<VoucherType> {
    return this.voucherTypesService.updateType(id, dto, user.claims.sub);
  }

  /*
   * ---------- vouchers ----------
   */

  @Post('vouchers')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('inv.voucher.create', { scope: 'any' })
  create(
    @Body() dto: CreateVoucherDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryVoucherDetail> {
    return this.vouchersService.createVoucher(dto, user.claims.sub, scope);
  }

  @Get('vouchers')
  @RequirePermission('inv.voucher.view', { scope: 'any' })
  list(
    @Query() query: ListVouchersQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<VoucherListResult> {
    return this.vouchersService.listVouchers(query, scope);
  }

  @Get('vouchers/:id')
  @RequirePermission('inv.voucher.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryVoucherDetail> {
    return this.vouchersService.getVoucher(id, scope);
  }

  @Patch('vouchers/:id')
  @RequirePermission('inv.voucher.create', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateVoucherDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryVoucherDetail> {
    return this.vouchersService.updateVoucher(id, dto, user.claims.sub, scope);
  }

  @Post('vouchers/:id/actions/post')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('inv.voucher.post', { scope: 'any' })
  post(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryVoucherDetail> {
    return this.vouchersService.postVoucher(
      id,
      user.claims.sub,
      scope,
      user.authorization.assignments,
    );
  }

  /*
   * APR — when the voucher type has an approval policy.
   */
  @Post('vouchers/:id/actions/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('inv.voucher.create', { scope: 'any' })
  submit(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryVoucherDetail> {
    return this.vouchersService.submitVoucher(id, user.claims.sub, scope);
  }

  /*
   * APR — no route permission: the policy names who signs (roles /
   * users); without a policy inv.voucher.post is checked inside.
   */
  @Post('vouchers/:id/actions/approve')
  @HttpCode(HttpStatus.OK)
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApprovalNoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<InventoryVoucherDetail> {
    return this.vouchersService.approveVoucher(
      id,
      ApprovalsService.actorFrom(user),
      dto.note ?? null,
    );
  }

  @Post('vouchers/:id/actions/reject')
  @HttpCode(HttpStatus.OK)
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApprovalReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<InventoryVoucherDetail> {
    return this.vouchersService.rejectVoucher(
      id,
      ApprovalsService.actorFrom(user),
      dto.reason,
    );
  }

  @Post('vouchers/:id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('inv.voucher.create', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoucherReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryVoucherDetail> {
    return this.vouchersService.cancelVoucher(
      id,
      dto.reason,
      user.claims.sub,
      scope,
    );
  }

  @Post('vouchers/:id/actions/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('inv.voucher.reverse', { scope: 'any' })
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoucherReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryVoucherDetail> {
    return this.vouchersService.reverseVoucher(
      id,
      dto.reason,
      user.claims.sub,
      scope,
    );
  }
}
