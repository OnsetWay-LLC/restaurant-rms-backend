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
import { PurchaseReasonDto } from '../orders/dto/purchase-reason.dto';

import { ConvertPurchaseRequestDto } from './dto/convert-purchase-request.dto';
import { CreatePurchaseRequestDto } from './dto/create-purchase-request.dto';
import { ListPurchaseRequestsQueryDto } from './dto/list-purchase-requests-query.dto';
import { UpdatePurchaseRequestDto } from './dto/update-purchase-request.dto';
import { PurchaseRequestsService } from './purchase-requests.service';
import type {
  PaginatedPurchaseRequests,
  PurchaseRequestView,
} from './purchase-requests.types';

/*
 * PUR — purchase requests. Approve / reject go through
 * POST /approvals/documents/pur_request/:id/….
 */
@Controller('purchasing/purchase-requests')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PurchaseRequestsController {
  constructor(private readonly requests: PurchaseRequestsService) {}

  @Get()
  @RequirePermission('pur.request.view', { scope: 'any' })
  list(
    @Query() query: ListPurchaseRequestsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PaginatedPurchaseRequests> {
    return this.requests.list(query, scope);
  }

  /* declared before :id so "from-reorder-alert" is never read as an id */
  @Post('from-reorder-alert/:alertId')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('pur.request.create', { scope: 'any' })
  fromReorderAlert(
    @Param('alertId', ParseUUIDPipe) alertId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseRequestView> {
    return this.requests.createFromReorderAlert(
      alertId,
      user.claims.sub,
      scope,
    );
  }

  @Get(':id')
  @RequirePermission('pur.request.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseRequestView> {
    return this.requests.get(id, scope);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('pur.request.create', { scope: 'any' })
  create(
    @Body() dto: CreatePurchaseRequestDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseRequestView> {
    return this.requests.create(dto, user.claims.sub, scope);
  }

  @Patch(':id')
  @RequirePermission('pur.request.create', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePurchaseRequestDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseRequestView> {
    return this.requests.update(id, dto, user.claims.sub, scope);
  }

  @Post(':id/actions/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.request.create', { scope: 'any' })
  submit(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseRequestView> {
    return this.requests.submit(id, user.claims.sub, scope);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.request.cancel', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PurchaseReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseRequestView> {
    return this.requests.cancel(id, dto.reason, user.claims.sub, scope);
  }

  /* the buyer turns an approved request into a draft purchase order */
  @Post(':id/actions/convert')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.order.create', { scope: 'any' })
  convert(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConvertPurchaseRequestDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{
    request: PurchaseRequestView;
    order_id: string;
    po_number: string;
  }> {
    return this.requests.convert(id, dto, user.claims.sub, scope);
  }
}
