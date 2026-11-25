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

import { CreatePurchaseOrderDto } from './dto/create-purchase-order.dto';
import { ListPurchaseOrdersQueryDto } from './dto/list-purchase-orders-query.dto';
import { PurchaseReasonDto } from './dto/purchase-reason.dto';
import { SubmitPurchaseOrderDto } from './dto/submit-purchase-order.dto';
import { UpdatePurchaseOrderDto } from './dto/update-purchase-order.dto';
import { PurchaseOrdersService } from './purchase-orders.service';
import type {
  PaginatedPurchaseOrders,
  PurchaseOrderProgress,
  PurchaseOrderView,
} from './purchase-orders.types';

/*
 * PUR — purchase orders. Follow the document's branch (data scope).
 * Approve / reject go through POST /approvals/documents/pur_order/:id/….
 */
@Controller('purchasing/purchase-orders')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PurchaseOrdersController {
  constructor(private readonly orders: PurchaseOrdersService) {}

  @Get()
  @RequirePermission('pur.order.view', { scope: 'any' })
  list(
    @Query() query: ListPurchaseOrdersQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PaginatedPurchaseOrders> {
    return this.orders.list(query, scope);
  }

  @Get(':id')
  @RequirePermission('pur.order.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseOrderView> {
    return this.orders.get(id, scope);
  }

  @Get(':id/progress')
  @RequirePermission('pur.order.view', { scope: 'any' })
  progress(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseOrderProgress> {
    return this.orders.progress(id, scope);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('pur.order.create', { scope: 'any' })
  create(
    @Body() dto: CreatePurchaseOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseOrderView> {
    return this.orders.create(dto, user.claims.sub, scope);
  }

  @Patch(':id')
  @RequirePermission('pur.order.create', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePurchaseOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseOrderView> {
    return this.orders.update(id, dto, user.claims.sub, scope);
  }

  @Post(':id/actions/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.order.create', { scope: 'any' })
  submit(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Body() dto: SubmitPurchaseOrderDto,
  ): Promise<PurchaseOrderView> {
    return this.orders.submit(
      id,
      user.claims.sub,
      scope,
      dto.confirm_below_moq ?? false,
    );
  }

  @Post(':id/actions/send')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.order.send', { scope: 'any' })
  send(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseOrderView> {
    return this.orders.send(id, user.claims.sub, scope);
  }

  @Post(':id/actions/revise')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.order.revise', { scope: 'any' })
  revise(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PurchaseReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseOrderView> {
    return this.orders.revise(id, dto.reason, user.claims.sub, scope);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.order.cancel', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PurchaseReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseOrderView> {
    return this.orders.cancel(id, dto.reason, user.claims.sub, scope);
  }

  @Post(':id/actions/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.order.close', { scope: 'any' })
  close(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PurchaseReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseOrderView> {
    return this.orders.close(id, dto.reason, user.claims.sub, scope);
  }
}
