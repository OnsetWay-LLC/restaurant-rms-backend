import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Sse,
  UseGuards,
} from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import { distinctUntilChanged, from, map, switchMap, timer } from 'rxjs';
import type { Observable } from 'rxjs';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { IssueRemoteCodeDto } from '../auth/dto/remote-approval.dto';
import { RemoteApprovalService } from '../auth/remote-approval.service';

import {
  MergeOrdersDto,
  MergeTablesDto,
  MoveLinesDto,
  NoSaleDto,
  ReprintDto,
  ReversePaymentDto,
  SplitEqualQueryDto,
  SplitOrderDto,
  TipsQueryDto,
  TransferOrderDto,
} from './dto/ops.dto';
import { ListFloorQueryDto } from './dto/table.dto';
import { TicketsQueryDto } from './dto/kitchen.dto';
import { KitchenService } from './kitchen.service';
import { OrderOpsService } from './order-ops.service';
import { PosExtrasService } from './pos-extras.service';
import { TableOpsService } from './table-ops.service';
import { TablesService } from './tables.service';
import { TipsService } from './tips.service';

/* POS-1e — transfer, move lines, merge, split, reverse a payment. */
@Controller('pos/orders')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class OrderOpsController {
  constructor(private readonly ops: OrderOpsService) {}

  @Post(':id/actions/transfer')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  transfer(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TransferOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.ops.transfer(id, dto, user, scope);
  }

  @Post(':id/actions/move-lines')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  moveLines(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MoveLinesDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.ops.moveLines(id, dto, user, scope);
  }

  @Post(':id/actions/merge')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  merge(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MergeOrdersDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.ops.merge(id, dto, user, scope);
  }

  @Post(':id/actions/split')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  split(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SplitOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.ops.split(id, dto, user, scope);
  }

  @Get(':id/split-equal')
  @RequirePermission('pos.order.view', { scope: 'any' })
  splitEqual(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: SplitEqualQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.ops.splitEqual(id, query.parts, user, scope);
  }

  /* the permission is checked inside: without it a manager PIN approves */
  @Post(':id/payments/:paymentId/actions/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.payment.create', { scope: 'any' })
  reversePayment(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body() dto: ReversePaymentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Ip() ip: string,
  ) {
    return this.ops.reversePayment(id, paymentId, dto, user, scope, ip);
  }
}

/* D2 — merge empty tables. */
@Controller('pos/tables')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TableOpsController {
  constructor(private readonly tables: TableOpsService) {}

  @Post('merge')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.create', { scope: 'any' })
  merge(@Body() dto: MergeTablesDto, @CurrentDataScope() scope: DataScope) {
    return this.tables.merge(dto, scope);
  }

  @Get(':id/group')
  @RequirePermission('pos.table.view', { scope: 'any' })
  group(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tables.group(id, scope);
  }

  @Post(':id/unmerge')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.create', { scope: 'any' })
  unmerge(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tables.unmerge(id, scope);
  }
}

/* B16 — remote manager approval code. */
@Controller('pos/approvals')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RemoteApprovalController {
  constructor(private readonly remote: RemoteApprovalService) {}

  @Post('remote-codes')
  @RequirePermission('pos.remote-approval.issue', { scope: 'any' })
  issue(
    @Body() dto: IssueRemoteCodeDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.remote.issue(dto, user, scope);
  }
}

/* B4 — tips per employee. */
@Controller('pos/tips')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TipsController {
  constructor(private readonly tips: TipsService) {}

  @Get()
  @RequirePermission('pos.tips.view', { scope: 'any' })
  branch(@Query() query: TipsQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.tips.forBranch(query, scope);
  }

  @Get('me')
  @RequirePermission('pos.order.view', { scope: 'any' })
  mine(
    @Query() query: TipsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tips.mine(query, user, scope);
  }
}

/* No-sale drawer opening and stamped invoice reprints. */
@Controller('pos')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PosExtrasController {
  constructor(private readonly extras: PosExtrasService) {}

  @Post('drawer/no-sale')
  @RequirePermission('pos.drawer.open', { scope: 'any' })
  noSale(
    @Body() dto: NoSaleDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.extras.noSale(dto, user, scope);
  }

  @Post('invoices/:id/reprints')
  @RequirePermission('pos.invoice.reprint', { scope: 'any' })
  reprint(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReprintDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.extras.reprint(id, dto, user, scope);
  }
}

/*
 * C5 — live updates for the floor plan and the kitchen as Server-Sent
 * Events (no extra package). Send the access token in the Authorization
 * header (fetch / an EventSource polyfill); an event is sent only when the
 * data changed.
 */
@Controller('pos/stream')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PosStreamController {
  constructor(
    private readonly tables: TablesService,
    private readonly kitchen: KitchenService,
  ) {}

  @Sse('floor')
  @RequirePermission('pos.table.view', { scope: 'any' })
  floor(
    @Query() query: ListFloorQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Observable<MessageEvent> {
    return timer(0, 2000).pipe(
      switchMap(() => from(this.tables.floor(query, scope))),
      map((snapshot: unknown) => JSON.stringify(snapshot)),
      distinctUntilChanged(),
      map((data: string) => ({
        type: 'floor',
        data: JSON.parse(data) as object,
      })),
    );
  }

  @Sse('kitchen')
  @RequirePermission('pos.kitchen.view', { scope: 'any' })
  kitchenTickets(
    @Query() query: TicketsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Observable<MessageEvent> {
    return timer(0, 2000).pipe(
      switchMap(() => from(this.kitchen.tickets(query, scope))),
      map((snapshot: unknown) => JSON.stringify(snapshot)),
      distinctUntilChanged(),
      map((data: string) => ({
        type: 'kitchen',
        data: JSON.parse(data) as object,
      })),
    );
  }
}
