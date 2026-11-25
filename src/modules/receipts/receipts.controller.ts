import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { contentDisposition } from '../system-tools/common/send-file';

import { ReceiptQueryDto, UpdateReceiptSettingsDto } from './dto/receipt.dto';
import { ReceiptsService } from './receipts.service';
import type { ReceiptJson } from './receipts.service';
import type { ReceiptDocType, ReceiptSettings } from './receipt.types';

/*
 * X5 - one print endpoint per document, one template for all of them:
 * GET /receipts/<module>/<document>/:id?paper=72mm|a4&format=html|pdf|json
 * Each route needs the view permission of the document itself (the data scope
 * of the branch is checked in the builder).
 */
@Controller('receipts')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReceiptsController {
  constructor(private readonly receipts: ReceiptsService) {}

  private async send(
    res: Response,
    docType: ReceiptDocType,
    id: string,
    query: ReceiptQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<ReceiptJson['body'] | undefined> {
    const out = await this.receipts.print(docType, id, query, user, scope);

    if (out.kind === 'json') return out.body;

    res.setHeader('Content-Type', out.contentType);
    res.setHeader(
      'Content-Disposition',
      query.download === true
        ? contentDisposition(out.filename)
        : `inline; filename="${out.filename}"`,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Receipt-Engine', out.engine);
    res.setHeader('X-Receipt-Paper', out.paper);
    res.setHeader('X-Receipt-Copy', String(out.copyNo));
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Disposition, X-Receipt-Engine, X-Receipt-Paper, X-Receipt-Copy',
    );
    res.send(out.data);

    return undefined;
  }

  /* ---------- POS ---------- */

  @Get('pos/invoices/:id')
  @RequirePermission('pos.invoice.view', { scope: 'any' })
  posInvoice(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ReceiptQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.send(res, 'pos_invoice', id, query, user, scope);
  }

  @Get('pos/refunds/:id')
  @RequirePermission('pos.invoice.view', { scope: 'any' })
  posRefund(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ReceiptQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.send(res, 'pos_refund', id, query, user, scope);
  }

  /* ---------- sales ---------- */

  @Get('sales/invoices/:id')
  @RequirePermission('sal.invoice.view', { scope: 'any' })
  salInvoice(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ReceiptQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.send(res, 'sal_invoice', id, query, user, scope);
  }

  @Get('sales/credit-notes/:id')
  @RequirePermission('sal.credit_note.view', { scope: 'any' })
  salCreditNote(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ReceiptQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.send(res, 'sal_credit_note', id, query, user, scope);
  }

  @Get('sales/receipt-vouchers/:id')
  @RequirePermission('sal.receipt_voucher.view', { scope: 'any' })
  salReceipt(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ReceiptQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.send(res, 'sal_receipt', id, query, user, scope);
  }

  /* ---------- purchasing ---------- */

  @Get('purchasing/requests/:id')
  @RequirePermission('pur.request.view', { scope: 'any' })
  purRequest(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ReceiptQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.send(res, 'pur_request', id, query, user, scope);
  }

  @Get('purchasing/orders/:id')
  @RequirePermission('pur.order.view', { scope: 'any' })
  purOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ReceiptQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.send(res, 'pur_order', id, query, user, scope);
  }

  @Get('purchasing/goods-receipts/:id')
  @RequirePermission('pur.receipt.view', { scope: 'any' })
  purReceipt(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ReceiptQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.send(res, 'pur_receipt', id, query, user, scope);
  }

  @Get('purchasing/invoices/:id')
  @RequirePermission('pur.invoice.view', { scope: 'any' })
  purInvoice(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ReceiptQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.send(res, 'pur_invoice', id, query, user, scope);
  }

  @Get('purchasing/returns/:id')
  @RequirePermission('pur.return.view', { scope: 'any' })
  purReturn(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ReceiptQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.send(res, 'pur_return', id, query, user, scope);
  }

  /* ---------- template settings ---------- */

  @Get('settings')
  @RequirePermission('rcp.settings.view', { scope: 'tenant' })
  settings(): Promise<ReceiptSettings> {
    return this.receipts.getSettings();
  }

  @Put('settings')
  @RequirePermission('rcp.settings.manage', { scope: 'tenant' })
  updateSettings(
    @Body() dto: UpdateReceiptSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ReceiptSettings> {
    return this.receipts.updateSettings(dto, user.claims.sub);
  }
}
