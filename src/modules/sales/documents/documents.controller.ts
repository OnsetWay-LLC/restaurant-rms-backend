import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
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
import { requireKey, setPageHeaders } from '../common/sal-paging';

import {
  CancelDocumentDto,
  CreateDocumentDto,
  FromDocumentDto,
  InvoiceFromDocumentDto,
  ListDocumentsQueryDto,
  UpdateDocumentDto,
} from './documents.dto';
import { DocumentsService } from './documents.service';

/* quotes, sales orders and delivery notes */
@Controller('sales/documents')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  @Get()
  @RequirePermission('sal.document.view', { scope: 'any' })
  async list(
    @Query() query: ListDocumentsQueryDto,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.documents.list(query, scope);

    setPageHeaders(res, result);

    return result;
  }

  @Get(':id')
  @RequirePermission('sal.document.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.get(id, scope);
  }

  @Post()
  @RequirePermission('sal.document.manage', { scope: 'any' })
  create(
    @Body() dto: CreateDocumentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.create(dto, user, scope);
  }

  @Patch(':id')
  @RequirePermission('sal.document.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDocumentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.update(id, dto, user, scope);
  }

  @Post(':id/send')
  @RequirePermission('sal.document.manage', { scope: 'any' })
  send(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.send(id, user, scope);
  }

  @Post(':id/accept')
  @RequirePermission('sal.document.manage', { scope: 'any' })
  accept(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.accept(id, user, scope);
  }

  @Post(':id/reject')
  @RequirePermission('sal.document.manage', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.reject(id, user, scope);
  }

  @Post(':id/confirm')
  @RequirePermission('sal.document.manage', { scope: 'any' })
  confirm(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.confirm(id, user, scope);
  }

  @Post(':id/cancel')
  @RequirePermission('sal.document.manage', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelDocumentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.cancel(id, dto, user, scope);
  }

  @Post(':id/convert-to-order')
  @RequirePermission('sal.document.manage', { scope: 'any' })
  toOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.quoteToOrder(id, user, scope);
  }

  @Post(':id/create-delivery-note')
  @RequirePermission('sal.document.manage', { scope: 'any' })
  toDeliveryNote(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FromDocumentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.orderToDeliveryNote(id, dto, user, scope);
  }

  @Post(':id/create-invoice')
  @RequirePermission('sal.invoice.create', { scope: 'any' })
  toInvoice(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: InvoiceFromDocumentDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.createInvoice(id, dto, requireKey(key), user, scope);
  }
}
