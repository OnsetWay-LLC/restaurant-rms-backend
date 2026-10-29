import {
  Body,
  Controller,
  Delete,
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

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { CreateTemplateDto } from './dto/create-template.dto';
import { CreateTransferDto } from './dto/create-transfer.dto';
import { GoodsIssueDto } from './dto/goods-issue.dto';
import { GoodsReceiptDto } from './dto/goods-receipt.dto';
import { ListTransfersQueryDto } from './dto/list-transfers-query.dto';
import { ShipmentDto } from './dto/shipment.dto';
import { SourceStockQueryDto } from './dto/source-stock-query.dto';
import { TransferLineDto } from './dto/transfer-line.dto';
import { TransferReasonDto } from './dto/transfer-reason.dto';
import {
  BatchTraceQueryDto,
  InTransitQueryDto,
  PerformanceQueryDto,
} from './dto/transfer-reports-query.dto';
import { TransferReturnDto } from './dto/transfer-return.dto';
import { TransferVarianceDto } from './dto/transfer-variance.dto';
import { UpdateTransferLineDto } from './dto/update-transfer-line.dto';
import { UpdateTransferDto } from './dto/update-transfer.dto';

import { TransferReportsService } from './transfer-reports.service';
import type {
  ControlTowerResult,
  DocumentChain,
} from './transfer-reports.service';
import { TransferVouchersService } from './transfer-vouchers.service';
import { TransfersService } from './transfers.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { ApprovalNoteDto } from '../approvals/dto/approval-policy.dto';

import type {
  SourceStockItem,
  BatchTraceRow,
  InTransitRow,
  PerformanceMetrics,
  TransferDetail,
  TransferListResult,
  TransferTemplate,
} from './transfers.types';

/*
 * TRF — transfers by vouchers. Data scope: a transfer is visible from
 * its source or destination branch; issue / approve / recall by the
 * source, receipt / close by the destination.
 */
@Controller('transfers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TransfersController {
  constructor(
    private readonly transfersService: TransfersService,
    private readonly vouchersService: TransferVouchersService,
    private readonly reportsService: TransferReportsService,
  ) {}

  /*
   * ---------- requests ----------
   */

  @Post('requests')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('trf.transfer_request.create', { scope: 'any' })
  create(
    @Body() dto: CreateTransferDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.transfersService.createTransfer(dto, user.claims.sub, scope);
  }

  @Post('requests/from-template/:templateId')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('trf.transfer_request.create', { scope: 'any' })
  createFromTemplate(
    @Param('templateId', ParseUUIDPipe) templateId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.transfersService.createFromTemplate(
      templateId,
      user.claims.sub,
      scope,
    );
  }

  /*
   * New request picker: active items the source can send (usable stock
   * minus open reservations). Permission on the target branch.
   */
  @Get('source-stock')
  @RequirePermission('trf.transfer_request.create', { scope: 'any' })
  sourceStock(
    @Query() query: SourceStockQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SourceStockItem[]> {
    return this.transfersService.sourceStock(query, scope);
  }

  @Get('requests')
  @RequirePermission('trf.transfer_request.view', { scope: 'any' })
  list(
    @Query() query: ListTransfersQueryDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TransferListResult> {
    return this.transfersService.listTransfers(query, scope, user.claims.sub);
  }

  @Get('requests/:id')
  @RequirePermission('trf.transfer_request.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.transfersService.getTransfer(id, scope);
  }

  @Patch('requests/:id')
  @RequirePermission('trf.transfer_request.update', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateTransferDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.transfersService.updateTransfer(
      id,
      dto,
      user.claims.sub,
      scope,
    );
  }

  @Post('requests/:id/lines')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('trf.transfer_request.update', { scope: 'any' })
  addLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TransferLineDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.transfersService.addLine(id, dto, scope);
  }

  @Patch('requests/:id/lines/:lineId')
  @RequirePermission('trf.transfer_request.update', { scope: 'any' })
  updateLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: UpdateTransferLineDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.transfersService.updateLine(id, lineId, dto, scope);
  }

  @Delete('requests/:id/lines/:lineId')
  @RequirePermission('trf.transfer_request.update', { scope: 'any' })
  deleteLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.transfersService.deleteLine(id, lineId, scope);
  }

  @Post('requests/:id/actions/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('trf.transfer_request.submit', { scope: 'any' })
  submit(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.transfersService.submitTransfer(id, user.claims.sub, scope);
  }

  /*
   * APR — no route permission: the owner's policy names who signs;
   * without a policy trf.transfer_request.approve / .reject on the
   * source branch is checked inside.
   */
  @Post('requests/:id/actions/approve')
  @HttpCode(HttpStatus.OK)
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApprovalNoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TransferDetail> {
    return this.transfersService.approveTransfer(
      id,
      ApprovalsService.actorFrom(user),
      dto.note ?? null,
    );
  }

  @Post('requests/:id/actions/reject')
  @HttpCode(HttpStatus.OK)
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TransferReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TransferDetail> {
    return this.transfersService.rejectTransfer(
      id,
      dto.reason,
      ApprovalsService.actorFrom(user),
    );
  }

  @Post('requests/:id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('trf.transfer_request.cancel', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TransferReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.transfersService.cancelTransfer(
      id,
      dto.reason,
      user.claims.sub,
      scope,
    );
  }

  /*
   * ---------- vouchers ----------
   */

  @Post('requests/:id/goods-issue')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('trf.goods_issue.create', { scope: 'any' })
  issue(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: GoodsIssueDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.vouchersService.issueGoods(id, dto, user.claims.sub, scope);
  }

  @Patch('requests/:id/shipment')
  @RequirePermission('trf.shipment.update', { scope: 'any' })
  shipment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ShipmentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.vouchersService.updateShipment(id, dto, user.claims.sub, scope);
  }

  @Post('requests/:id/actions/recall')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('trf.shipment.recall', { scope: 'any' })
  recall(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TransferReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.vouchersService.recallShipment(
      id,
      dto.reason,
      user.claims.sub,
      scope,
    );
  }

  @Post('requests/:id/goods-receipt')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('trf.goods_receipt.create', { scope: 'any' })
  receive(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: GoodsReceiptDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.vouchersService.receiveGoods(id, dto, user.claims.sub, scope);
  }

  @Post('requests/:id/goods-receipt/finalize')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('trf.goods_receipt.finalize', { scope: 'any' })
  finalize(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.vouchersService.finalize(id, user.claims.sub, scope);
  }

  @Post('requests/:id/returns')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('trf.return_in_transit.create', { scope: 'any' })
  returnGoods(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TransferReturnDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.vouchersService.returnGoods(id, dto, user.claims.sub, scope);
  }

  @Post('requests/:id/variances')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('trf.variance.classify', { scope: 'any' })
  variances(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TransferVarianceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferDetail> {
    return this.vouchersService.classifyVariances(
      id,
      dto,
      user.claims.sub,
      scope,
    );
  }

  @Post('requests/:id/actions/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('trf.transfer.reverse', { scope: 'tenant' })
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TransferReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TransferDetail> {
    return this.vouchersService.reverseTransfer(
      id,
      dto.reason,
      user.claims.sub,
    );
  }

  /*
   * ---------- read side ----------
   */

  @Get('requests/:id/reconciliation')
  @RequirePermission('trf.transfer_request.view', { scope: 'any' })
  reconciliation(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): ReturnType<TransferReportsService['getReconciliation']> {
    return this.reportsService.getReconciliation(id, scope);
  }

  @Get('requests/:id/document-chain')
  @RequirePermission('trf.transfer_request.view', { scope: 'any' })
  documentChain(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<DocumentChain> {
    return this.reportsService.getDocumentChain(id, scope);
  }

  @Get('in-transit-stock')
  @RequirePermission('trf.in_transit_stock.view', { scope: 'any' })
  inTransit(
    @Query() query: InTransitQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InTransitRow[]> {
    return this.reportsService.getInTransit(query, scope);
  }

  @Get('batch-trace')
  @RequirePermission('trf.batch_trace.view', { scope: 'any' })
  batchTrace(
    @Query() query: BatchTraceQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<BatchTraceRow[]> {
    return this.reportsService.getBatchTrace(query, scope);
  }

  @Get('control-tower')
  @RequirePermission('trf.control_tower.view', { scope: 'any' })
  controlTower(
    @Query() query: ListTransfersQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ControlTowerResult> {
    return this.reportsService.getControlTower(query, scope);
  }

  @Get('performance-metrics')
  @RequirePermission('trf.performance_report.view', { scope: 'any' })
  performance(
    @Query() query: PerformanceQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PerformanceMetrics> {
    return this.reportsService.getPerformance(query, scope);
  }

  /*
   * ---------- templates (FR-TRF-026) ----------
   */

  @Post('templates')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('trf.transfer_template.create', { scope: 'any' })
  createTemplate(
    @Body() dto: CreateTemplateDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TransferTemplate> {
    return this.transfersService.createTemplate(dto, user.claims.sub, scope);
  }

  @Get('templates')
  @RequirePermission('trf.transfer_template.view', { scope: 'any' })
  listTemplates(): Promise<TransferTemplate[]> {
    return this.transfersService.listTemplates();
  }

  @Delete('templates/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('trf.transfer_template.delete_soft', { scope: 'tenant' })
  deleteTemplate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<void> {
    return this.transfersService.deleteTemplate(id, user.claims.sub);
  }
}
