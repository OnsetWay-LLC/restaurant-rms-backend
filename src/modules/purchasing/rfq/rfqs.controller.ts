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
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { createReadStream } from 'node:fs';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { PurchaseReasonDto } from '../orders/dto/purchase-reason.dto';

import { CreateRfqDto } from './dto/create-rfq.dto';
import { ListRfqsQueryDto } from './dto/list-rfqs-query.dto';
import {
  AwardLinesDto,
  AwardRfqDto,
  RecordRfqQuoteDto,
} from './dto/record-rfq-quote.dto';
import { SendRfqDto } from './dto/send-rfq.dto';
import { UpdateRfqDto } from './dto/update-rfq.dto';
import { RfqAttachmentsService } from './rfq-attachments.service';
import { RfqInvitationsService } from './rfq-invitations.service';
import { RfqsService } from './rfqs.service';
import type { PaginatedRfqs, RfqComparison, RfqView } from './rfqs.types';

/*
 * PUR — requests for quotation. Follow the document's branch.
 */
@Controller('purchasing/rfqs')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RfqsController {
  constructor(
    private readonly rfqs: RfqsService,
    private readonly invitations: RfqInvitationsService,
    private readonly attachments: RfqAttachmentsService,
  ) {}

  @Get()
  @RequirePermission('pur.rfq.view', { scope: 'any' })
  list(
    @Query() query: ListRfqsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PaginatedRfqs> {
    return this.rfqs.list(query, scope);
  }

  /* a supplier's attached file — always downloaded as an attachment */
  @Get(':id/attachments/:attachmentId/download')
  @RequirePermission('pur.rfq.view', { scope: 'any' })
  async download(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('attachmentId', ParseUUIDPipe) attachmentId: string,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    const file = await this.attachments.prepareDownload(
      id,
      attachmentId,
      scope,
      currentUser.claims.sub,
    );

    response.set({
      'Content-Type': file.mime,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      'X-Content-Type-Options': 'nosniff',
    });

    return new StreamableFile(createReadStream(file.path));
  }

  @Get(':id')
  @RequirePermission('pur.rfq.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<RfqView> {
    return this.rfqs.get(id, scope);
  }

  @Get(':id/comparison')
  @RequirePermission('pur.rfq.view', { scope: 'any' })
  comparison(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<RfqComparison> {
    return this.rfqs.comparison(id, scope);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('pur.rfq.manage', { scope: 'any' })
  create(
    @Body() dto: CreateRfqDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<RfqView> {
    return this.rfqs.create(dto, user.claims.sub, scope);
  }

  @Patch(':id')
  @RequirePermission('pur.rfq.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRfqDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<RfqView> {
    return this.rfqs.update(id, dto, user.claims.sub, scope);
  }

  @Post(':id/actions/send')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.rfq.manage', { scope: 'any' })
  async send(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendRfqDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<RfqView> {
    await this.rfqs.send(id, user.claims.sub, scope);
    await this.invitations.sendAll(id, dto?.language);

    return this.rfqs.get(id, scope);
  }

  /* re-send the email + a fresh link to one supplier */
  @Post(':id/suppliers/:supplierId/actions/resend')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.rfq.manage', { scope: 'any' })
  resend(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('supplierId', ParseUUIDPipe) supplierId: string,
    @Body() dto: SendRfqDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<RfqView> {
    return this.invitations.resend(id, supplierId, scope, dto?.language);
  }

  /* per-line award: several suppliers, one draft PO each */
  @Post(':id/award-lines')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.rfq.manage', { scope: 'any' })
  awardLines(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AwardLinesDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.rfqs.awardLines(id, dto, user.claims.sub, scope);
  }

  @Post(':id/quotes')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.rfq.manage', { scope: 'any' })
  recordQuote(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordRfqQuoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<RfqView> {
    return this.rfqs.recordQuote(id, dto, user.claims.sub, scope);
  }

  /* the awarded quote becomes a DRAFT purchase order */
  @Post(':id/award')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.rfq.manage', { scope: 'any' })
  award(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AwardRfqDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{ rfq: RfqView; order_id: string; po_number: string }> {
    return this.rfqs.award(id, dto.quote_id, user.claims.sub, scope);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.rfq.manage', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PurchaseReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<RfqView> {
    return this.rfqs.cancel(id, dto.reason, user.claims.sub, scope);
  }
}
