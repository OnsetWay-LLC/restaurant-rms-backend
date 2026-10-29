import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { StockCountsService } from '../inventory/stock-counts/stock-counts.service';
import { VouchersService } from '../inventory/vouchers/vouchers.service';
import { PurchaseInvoicesService } from '../purchasing/invoices/purchase-invoices.service';
import { PurchaseOrdersService } from '../purchasing/orders/purchase-orders.service';
import { PurchaseRequestsService } from '../purchasing/requests/purchase-requests.service';
import { TransfersService } from '../transfers/transfers.service';

import { ApprovalsService } from './approvals.service';
import {
  ApprovalNoteDto,
  ApprovalReasonDto,
  ListPoliciesQueryDto,
  UpsertApprovalPolicyDto,
} from './dto/approval-policy.dto';
import { DocumentTypePipe } from './document-type.pipe';
import type {
  ApprovalDecisionRow,
  ApprovalDocumentType,
  ApprovalInboxRow,
  ApprovalPolicy,
} from './approvals.types';

/*
 * APR — approval setup (owner) + one inbox and one approve / reject for
 * every document that waits for a signature.
 */
@Controller('approvals')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ApprovalsController {
  constructor(
    private readonly approvals: ApprovalsService,
    private readonly vouchers: VouchersService,
    private readonly transfers: TransfersService,
    private readonly counts: StockCountsService,
    private readonly purchaseRequests: PurchaseRequestsService,
    private readonly purchaseOrders: PurchaseOrdersService,
    private readonly purchaseInvoices: PurchaseInvoicesService,
  ) {}

  /*
   * ---------- setup ----------
   */

  @Get('policies')
  @RequirePermission('apr.policy.view', { scope: 'tenant' })
  listPolicies(
    @Query() query: ListPoliciesQueryDto,
  ): Promise<ApprovalPolicy[]> {
    return this.approvals.listPolicies(query.document_type);
  }

  @Get('policies/:id')
  @RequirePermission('apr.policy.view', { scope: 'tenant' })
  getPolicy(@Param('id', ParseUUIDPipe) id: string): Promise<ApprovalPolicy> {
    return this.approvals.getPolicy(id);
  }

  /*
   * Create or replace the policy of a document type (or voucher type).
   */
  @Put('policies')
  @RequirePermission('apr.policy.configure', { scope: 'tenant' })
  upsertPolicy(
    @Body() dto: UpsertApprovalPolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ApprovalPolicy> {
    return this.approvals.upsertPolicy(dto, user.claims.sub);
  }

  /*
   * Remove → that document type goes back to the old rule.
   */
  @Delete('policies/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('apr.policy.configure', { scope: 'tenant' })
  deletePolicy(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    return this.approvals.deletePolicy(id);
  }

  /*
   * ---------- signing ----------
   */

  /*
   * Documents waiting for the current user's signature.
   */
  @Get('inbox')
  inbox(
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ApprovalInboxRow[]> {
    return this.approvals.inbox(ApprovalsService.actorFrom(user));
  }

  /*
   * Signatures of one document (the detail screens also return them).
   */
  @Get('documents/:type/:id/history')
  @RequirePermission('apr.policy.view', { scope: 'tenant' })
  history(
    @Param('type', DocumentTypePipe) type: ApprovalDocumentType,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ApprovalDecisionRow[]> {
    return this.approvals.history(type, id);
  }

  @Post('documents/:type/:id/approve')
  @HttpCode(HttpStatus.OK)
  approve(
    @Param('type', DocumentTypePipe) type: ApprovalDocumentType,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApprovalNoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<unknown> {
    const actor = ApprovalsService.actorFrom(user);
    const note = dto.note ?? null;

    switch (type) {
      case 'inv_voucher':
        return this.vouchers.approveVoucher(id, actor, note);
      case 'trf_transfer':
        return this.transfers.approveTransfer(id, actor, note);
      case 'pur_request':
        return this.purchaseRequests.approve(id, actor, note);
      case 'pur_order':
        return this.purchaseOrders.approve(id, actor, note);
      case 'pur_invoice':
        return this.purchaseInvoices.approve(id, actor, note);
      default:
        return this.counts.approveCount(id, actor, note);
    }
  }

  @Post('documents/:type/:id/reject')
  @HttpCode(HttpStatus.OK)
  reject(
    @Param('type', DocumentTypePipe) type: ApprovalDocumentType,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApprovalReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<unknown> {
    const actor = ApprovalsService.actorFrom(user);

    switch (type) {
      case 'inv_voucher':
        return this.vouchers.rejectVoucher(id, actor, dto.reason);
      case 'trf_transfer':
        return this.transfers.rejectTransfer(id, dto.reason, actor);
      case 'pur_request':
        return this.purchaseRequests.reject(id, actor, dto.reason);
      case 'pur_order':
        return this.purchaseOrders.reject(id, actor, dto.reason);
      case 'pur_invoice':
        return this.purchaseInvoices.reject(id, actor, dto.reason);
      default:
        return this.counts.rejectCount(id, actor, dto.reason);
    }
  }
}
