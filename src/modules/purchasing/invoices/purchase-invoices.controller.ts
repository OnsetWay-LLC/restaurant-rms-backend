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
import { ApprovalsService } from '../../approvals/approvals.service';

import { CreatePurchaseInvoiceDto } from './dto/create-purchase-invoice.dto';
import {
  ApproveInvoiceDto,
  RejectInvoiceDto,
} from './dto/invoice-approval.dto';
import { InvoiceFromDocumentDto } from './dto/invoice-from-document.dto';
import { InvoiceReasonDto } from './dto/invoice-reason.dto';
import { ListPurchaseInvoicesQueryDto } from './dto/list-purchase-invoices-query.dto';
import { UpdatePurchaseInvoiceDto } from './dto/update-purchase-invoice.dto';
import { PurchaseInvoicesService } from './purchase-invoices.service';
import type {
  InvoiceMatchResultView,
  PaginatedInvoices,
  PurchaseInvoiceDetail,
} from './purchase-invoices.types';

/*
 * PUR — supplier invoices. approve / reject carry no permission
 * decorator: the approvals engine decides who may sign.
 */
@Controller('purchasing/invoices')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PurchaseInvoicesController {
  constructor(private readonly invoices: PurchaseInvoicesService) {}

  @Get()
  @RequirePermission('pur.invoice.view', { scope: 'any' })
  list(
    @Query() query: ListPurchaseInvoicesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PaginatedInvoices> {
    return this.invoices.list(query, scope);
  }

  @Post()
  @RequirePermission('pur.invoice.create', { scope: 'any' })
  create(
    @Body() dto: CreatePurchaseInvoiceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    return this.invoices.create(dto, user.claims.sub, scope);
  }

  @Post('from-receipt/:receiptId')
  @RequirePermission('pur.invoice.create', { scope: 'any' })
  createFromReceipt(
    @Param('receiptId', ParseUUIDPipe) receiptId: string,
    @Body() dto: InvoiceFromDocumentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    return this.invoices.createFromReceipt(
      receiptId,
      dto,
      user.claims.sub,
      scope,
    );
  }

  @Post('from-order/:orderId')
  @RequirePermission('pur.invoice.create', { scope: 'any' })
  createFromOrder(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Body() dto: InvoiceFromDocumentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    return this.invoices.createFromOrder(orderId, dto, user.claims.sub, scope);
  }

  @Get(':id')
  @RequirePermission('pur.invoice.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    return this.invoices.get(id, scope);
  }

  @Patch(':id')
  @RequirePermission('pur.invoice.create', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePurchaseInvoiceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    return this.invoices.update(id, dto, user.claims.sub, scope);
  }

  @Get(':id/match')
  @RequirePermission('pur.invoice.view', { scope: 'any' })
  getMatch(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{ match_status: string; results: InvoiceMatchResultView[] }> {
    return this.invoices.getMatch(id, scope);
  }

  @Post(':id/actions/match')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.invoice.create', { scope: 'any' })
  match(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    return this.invoices.match(id, user.claims.sub, scope);
  }

  @Post(':id/actions/override-match')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.invoice.override_match', { scope: 'any' })
  overrideMatch(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: InvoiceReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    return this.invoices.overrideMatch(id, dto.reason, user.claims.sub, scope);
  }

  @Post(':id/actions/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.invoice.create', { scope: 'any' })
  submit(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    return this.invoices.submit(id, user.claims.sub, scope);
  }

  @Post(':id/actions/approve')
  @HttpCode(HttpStatus.OK)
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApproveInvoiceDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PurchaseInvoiceDetail> {
    return this.invoices.approve(
      id,
      ApprovalsService.actorFrom(user),
      dto.note?.trim() || null,
    );
  }

  @Post(':id/actions/reject')
  @HttpCode(HttpStatus.OK)
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectInvoiceDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PurchaseInvoiceDetail> {
    return this.invoices.reject(
      id,
      ApprovalsService.actorFrom(user),
      dto.reason,
    );
  }

  @Post(':id/actions/post')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.invoice.post', { scope: 'any' })
  post(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    return this.invoices.post(id, user.claims.sub, scope);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.invoice.create', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: InvoiceReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    return this.invoices.cancel(id, dto.reason, user.claims.sub, scope);
  }

  @Post(':id/actions/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.invoice.reverse', { scope: 'any' })
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: InvoiceReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    return this.invoices.reverse(id, dto.reason, user, scope);
  }
}
