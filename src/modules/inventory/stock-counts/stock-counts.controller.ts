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

import { AddCountLineDto } from './dto/add-count-line.dto';
import { BulkUpdateCountLinesDto } from './dto/bulk-update-count-lines.dto';
import { CancelStockCountDto } from './dto/cancel-stock-count.dto';
import { CreateStockCountDto } from './dto/create-stock-count.dto';
import { ListStockCountsQueryDto } from './dto/list-stock-counts-query.dto';
import { UpdateCountLineDto } from './dto/update-count-line.dto';

import { ApprovalsService } from '../../approvals/approvals.service';
import {
  ApprovalNoteDto,
  ApprovalReasonDto,
} from '../../approvals/dto/approval-policy.dto';
import { StockCountsService } from './stock-counts.service';

import type {
  StockCountDetail,
  StockCountListResult,
} from './stock-counts.types';

/*
 * FR-INV-007 — stock counts. Access follows the warehouse's branch.
 */
@Controller('inventory/stock-counts')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class StockCountsController {
  constructor(private readonly stockCountsService: StockCountsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('inv.count.create', { scope: 'any' })
  createCount(
    @Body() dto: CreateStockCountDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<StockCountDetail> {
    return this.stockCountsService.createCount(
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  @Get()
  @RequirePermission('inv.count.update', { scope: 'any' })
  listCounts(
    @Query() query: ListStockCountsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<StockCountListResult> {
    return this.stockCountsService.listCounts(query, scope);
  }

  @Get(':id')
  @RequirePermission('inv.count.update', { scope: 'any' })
  getCount(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<StockCountDetail> {
    return this.stockCountsService.getCount(id, scope);
  }

  @Patch(':id/lines')
  @RequirePermission('inv.count.update', { scope: 'any' })
  bulkUpdateLines(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: BulkUpdateCountLinesDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<StockCountDetail> {
    return this.stockCountsService.bulkUpdateLines(
      id,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  @Patch(':id/lines/:lineId')
  @RequirePermission('inv.count.update', { scope: 'any' })
  updateLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: UpdateCountLineDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<StockCountDetail> {
    return this.stockCountsService.updateLine(
      id,
      lineId,
      dto.counted_qty,
      currentUser.claims.sub,
      scope,
    );
  }

  @Post(':id/lines')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('inv.count.update', { scope: 'any' })
  addLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddCountLineDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<StockCountDetail> {
    return this.stockCountsService.addLine(
      id,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  /*
   * APR — with an approval policy: submit, then each level approves.
   */
  @Post(':id/actions/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('inv.count.update', { scope: 'any' })
  submitCount(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<StockCountDetail> {
    return this.stockCountsService.submitCount(
      id,
      currentUser.claims.sub,
      scope,
    );
  }

  /*
   * APR — no route permission: the policy names who signs; without a
   * policy inv.count.approve on the count's branch is checked inside.
   */
  @Post(':id/actions/approve')
  @HttpCode(HttpStatus.OK)
  approveCount(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApprovalNoteDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<StockCountDetail> {
    return this.stockCountsService.approveCount(
      id,
      ApprovalsService.actorFrom(currentUser),
      dto.note ?? null,
    );
  }

  @Post(':id/actions/reject')
  @HttpCode(HttpStatus.OK)
  rejectCount(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApprovalReasonDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<StockCountDetail> {
    return this.stockCountsService.rejectCount(
      id,
      ApprovalsService.actorFrom(currentUser),
      dto.reason,
    );
  }

  @Post(':id/actions/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('inv.count.approve', { scope: 'any' })
  reverseCount(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelStockCountDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<StockCountDetail> {
    return this.stockCountsService.reverseCount(
      id,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('inv.count.create', { scope: 'any' })
  cancelCount(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelStockCountDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<StockCountDetail> {
    return this.stockCountsService.cancelCount(
      id,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }
}
