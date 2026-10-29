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

import { CreateGoodsReceiptDto } from './dto/create-goods-receipt.dto';
import { ListGoodsReceiptsQueryDto } from './dto/list-goods-receipts-query.dto';
import { ApproveOverReceiptDto, InspectReceiptDto } from './dto/receipt-qc.dto';
import { ReceiptFromOrderDto } from './dto/receipt-from-order.dto';
import { ReceiptReasonDto } from './dto/receipt-reason.dto';
import { UpdateGoodsReceiptDto } from './dto/update-goods-receipt.dto';
import { GoodsReceiptsService } from './goods-receipts.service';
import type {
  GoodsReceiptDetail,
  PaginatedReceipts,
} from './goods-receipts.types';

/*
 * PUR — goods receipts (GRN). No approval engine: posting needs
 * pur.receipt.post.
 */
@Controller('purchasing/goods-receipts')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class GoodsReceiptsController {
  constructor(private readonly receipts: GoodsReceiptsService) {}

  @Get()
  @RequirePermission('pur.receipt.view', { scope: 'any' })
  list(
    @Query() query: ListGoodsReceiptsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PaginatedReceipts> {
    return this.receipts.list(query, scope);
  }

  /* FR-PUR-009 — the reason codes of a rejected quantity */
  @Get('reject-reasons')
  @RequirePermission('pur.receipt.view', { scope: 'any' })
  rejectReasons() {
    return this.receipts.listRejectReasons();
  }

  @Post()
  @RequirePermission('pur.receipt.create', { scope: 'any' })
  create(
    @Body() dto: CreateGoodsReceiptDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    return this.receipts.create(dto, user.claims.sub, scope);
  }

  @Post('from-order/:orderId')
  @RequirePermission('pur.receipt.create', { scope: 'any' })
  createFromOrder(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Body() dto: ReceiptFromOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    return this.receipts.createFromOrder(orderId, dto, user.claims.sub, scope);
  }

  @Get(':id')
  @RequirePermission('pur.receipt.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    return this.receipts.get(id, scope);
  }

  @Patch(':id')
  @RequirePermission('pur.receipt.create', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateGoodsReceiptDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    return this.receipts.update(id, dto, user.claims.sub, scope);
  }

  @Post(':id/actions/post')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.receipt.post', { scope: 'any' })
  post(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    return this.receipts.post(
      id,
      user.claims.sub,
      scope,
      user.authorization.assignments,
    );
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.receipt.create', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReceiptReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    return this.receipts.cancel(id, dto.reason, user.claims.sub, scope);
  }

  @Post(':id/actions/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.receipt.reverse', { scope: 'any' })
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReceiptReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    return this.receipts.reverse(id, dto.reason, user.claims.sub, scope);
  }

  /* FR-PUR-009 */
  @Post(':id/actions/inspect')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.receipt.qc', { scope: 'any' })
  inspect(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: InspectReceiptDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    return this.receipts.inspect(id, dto, user.claims.sub, scope);
  }

  /* FR-PUR-008 */
  @Post(':id/actions/approve-over-receipt')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.receipt.approve_over', { scope: 'any' })
  approveOverReceipt(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApproveOverReceiptDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<GoodsReceiptDetail> {
    return this.receipts.approveOverReceipt(
      id,
      dto.reason,
      user.claims.sub,
      scope,
    );
  }
}
