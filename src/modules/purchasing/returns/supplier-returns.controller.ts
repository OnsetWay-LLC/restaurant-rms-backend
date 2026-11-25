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

import {
  CreateReturnFromReceiptDto,
  CreateSupplierReturnDto,
} from './dto/create-supplier-return.dto';
import {
  CreateUnlinkedReturnDto,
  RejectReturnDto,
  ReturnDecisionDto,
  UpdateUnlinkedReturnDto,
} from './dto/unlinked-return.dto';
import { ListSupplierReturnsQueryDto } from './dto/list-supplier-returns-query.dto';
import {
  CancelSupplierReturnDto,
  UpdateSupplierReturnDto,
} from './dto/update-supplier-return.dto';
import { SupplierReturnsService } from './supplier-returns.service';
import type {
  PaginatedReturns,
  SupplierReturnView,
} from './supplier-returns.types';

/*
 * PUR — returns to suppliers.
 */
@Controller('purchasing/returns')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SupplierReturnsController {
  constructor(private readonly returns: SupplierReturnsService) {}

  @Get()
  @RequirePermission('pur.return.view', { scope: 'any' })
  list(
    @Query() query: ListSupplierReturnsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PaginatedReturns> {
    return this.returns.list(query, scope);
  }

  /* BR-PUR-07 — a return that is not linked to a receipt */
  @Post('unlinked')
  @RequirePermission('pur.return.create', { scope: 'any' })
  createUnlinked(
    @Body() dto: CreateUnlinkedReturnDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SupplierReturnView> {
    return this.returns.createUnlinked(dto, user, scope);
  }

  @Get(':id')
  @RequirePermission('pur.return.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SupplierReturnView> {
    return this.returns.get(id, scope);
  }

  @Post()
  @RequirePermission('pur.return.create', { scope: 'any' })
  create(
    @Body() dto: CreateSupplierReturnDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SupplierReturnView> {
    return this.returns.create(dto, user, scope);
  }

  @Post('from-receipt/:receiptId')
  @RequirePermission('pur.return.create', { scope: 'any' })
  createFromReceipt(
    @Param('receiptId', ParseUUIDPipe) receiptId: string,
    @Body() dto: CreateReturnFromReceiptDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SupplierReturnView> {
    return this.returns.createFromReceipt(receiptId, dto, user, scope);
  }

  @Patch(':id')
  @RequirePermission('pur.return.create', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSupplierReturnDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SupplierReturnView> {
    return this.returns.update(id, dto, user, scope);
  }

  @Patch(':id/unlinked')
  @RequirePermission('pur.return.create', { scope: 'any' })
  updateUnlinked(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateUnlinkedReturnDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SupplierReturnView> {
    return this.returns.updateUnlinked(id, dto, user, scope);
  }

  @Post(':id/actions/post')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.return.post', { scope: 'any' })
  post(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SupplierReturnView> {
    return this.returns.post(id, user, scope);
  }

  @Post(':id/actions/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.return.post', { scope: 'any' })
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelSupplierReturnDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SupplierReturnView> {
    return this.returns.reverse(id, dto, user, scope);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.return.create', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelSupplierReturnDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SupplierReturnView> {
    return this.returns.cancel(id, dto, user, scope);
  }

  @Post(':id/actions/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.return.create', { scope: 'any' })
  submit(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SupplierReturnView> {
    return this.returns.submitUnlinked(id, user, scope);
  }

  @Post(':id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.return.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReturnDecisionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SupplierReturnView> {
    return this.returns.approveUnlinked(id, dto.note, user, scope);
  }

  @Post(':id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.return.approve', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectReturnDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SupplierReturnView> {
    return this.returns.rejectUnlinked(id, dto.note, user, scope);
  }
}
