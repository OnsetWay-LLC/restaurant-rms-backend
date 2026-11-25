import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { DlvAdminService } from './dlv-admin.service';
import { DlvDispatchService } from './dlv-dispatch.service';
import { DlvDriverCashService } from './dlv-driver-cash.service';
import { DlvOrdersService } from './dlv-orders.service';
import {
  AdjustPromiseDto,
  AssignDto,
  BoardQueryDto,
  CancelDeliveryOrderDto,
  ChangeAddressDto,
  CreateDeliveryOrderDto,
  CreateTripDto,
  DecideFailedDto,
  FailDeliveryDto,
  ForceStatusDto,
  HandoverDto,
  HolidayDto,
  IssueFloatDto,
  ListDeliveryOrdersQueryDto,
  ListSettlementsQueryDto,
  PositionQueryDto,
  RejectAssignmentDto,
  ReverseDto,
  SettleDriverDto,
  SetTaxRoleDto,
  SuggestionsQueryDto,
  TransitionDto,
  UpdateOpsSettingsDto,
} from './dto/ops.dto';

/* FR-DLV-002 / 005 / 006 / 007 — internal delivery orders */
@Controller('delivery/orders')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DlvOrdersController {
  constructor(private readonly service: DlvOrdersService) {}

  @Get()
  @RequirePermission('delivery.order.view', { scope: 'any' })
  list(
    @Query() q: ListDeliveryOrdersQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.list(q, scope);
  }

  @Get('board')
  @RequirePermission('delivery.order.view', { scope: 'any' })
  board(@Query() q: BoardQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.service.board(q.branch_id, scope);
  }

  @Get(':id')
  @RequirePermission('delivery.order.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.get(id, scope);
  }

  @Post()
  @RequirePermission('delivery.order.create', { scope: 'any' })
  create(
    @Body() dto: CreateDeliveryOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.service.create(dto, user, scope, key);
  }

  @Post(':id/actions/transition')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.order.manage', { scope: 'any' })
  transition(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TransitionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.transition(id, dto, user, scope);
  }

  @Post(':id/actions/force-status')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.status.force', { scope: 'any' })
  force(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ForceStatusDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.force(id, dto.to, dto.reason, user, scope);
  }

  @Post(':id/actions/fail')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.order.manage', { scope: 'any' })
  fail(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FailDeliveryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.fail(id, dto, user, scope);
  }

  @Post(':id/actions/decide')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.order.manage', { scope: 'any' })
  decide(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideFailedDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.decide(id, dto, user, scope);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.order.manage', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelDeliveryOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.cancel(id, dto.reason, user, scope);
  }

  @Post(':id/actions/adjust-promise')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.promise.adjust', { scope: 'any' })
  adjustPromise(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdjustPromiseDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.adjustPromise(id, dto, user, scope);
  }

  @Patch(':id/address')
  @RequirePermission('delivery.order.manage', { scope: 'any' })
  address(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeAddressDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.changeAddress(id, dto, user, scope);
  }
}

/* FR-DLV-004 — dispatch board, assignment, trips (batching) */
@Controller('delivery/dispatch')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DlvDispatchController {
  constructor(private readonly service: DlvDispatchService) {}

  @Get('board')
  @RequirePermission('delivery.dispatch.view', { scope: 'any' })
  board(@Query() q: SuggestionsQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.service.board(q.branch_id, scope);
  }

  @Get('suggestions')
  @RequirePermission('delivery.dispatch.view', { scope: 'any' })
  suggestions(
    @Query() q: SuggestionsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.suggestions(q.branch_id, scope);
  }

  @Get('orders/:id/candidates')
  @RequirePermission('delivery.dispatch.view', { scope: 'any' })
  candidates(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.candidates(id, scope);
  }

  @Post('assign')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.dispatch.assign', { scope: 'any' })
  assign(
    @Body() dto: AssignDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.assign(dto, user, scope);
  }

  @Post('trips')
  @RequirePermission('delivery.dispatch.assign', { scope: 'any' })
  trip(
    @Body() dto: CreateTripDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.createTrip(dto, user, scope);
  }

  @Get('trips/:id')
  @RequirePermission('delivery.dispatch.view', { scope: 'any' })
  getTrip(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.trip(id);
  }

  @Post('orders/:id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.order.manage', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectAssignmentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.reject(id, dto.reason, user, scope);
  }

  @Post('orders/:id/unassign')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.dispatch.assign', { scope: 'any' })
  unassign(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectAssignmentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.unassign(id, dto.reason, user, scope);
  }
}

/* FR-DLV-008 — driver cash float and daily settlement */
@Controller('delivery/driver-cash')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DlvDriverCashController {
  constructor(private readonly service: DlvDriverCashService) {}

  @Post('float')
  @RequirePermission('delivery.float.issue', { scope: 'any' })
  float(
    @Body() dto: IssueFloatDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.issueFloat(dto, user, scope);
  }

  @Post('handover')
  @RequirePermission('delivery.settlement.manage', { scope: 'any' })
  handover(
    @Body() dto: HandoverDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.handover(dto, user, scope);
  }

  @Get('drivers/:driverId/position')
  @RequirePermission('delivery.settlement.view', { scope: 'any' })
  position(
    @Param('driverId', ParseUUIDPipe) driverId: string,
    @Query() q: PositionQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.position(driverId, q.branch_id, scope);
  }

  @Post('settlements')
  @RequirePermission('delivery.settlement.manage', { scope: 'any' })
  settle(
    @Body() dto: SettleDriverDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.service.settle(dto, user, scope, key);
  }

  @Get('settlements')
  @RequirePermission('delivery.settlement.view', { scope: 'any' })
  list(
    @Query() q: ListSettlementsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.list(q, scope);
  }

  @Get('settlements/:id')
  @RequirePermission('delivery.settlement.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.getSettlement(id, scope);
  }

  @Post('settlements/:id/actions/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.settlement.approve_variance', { scope: 'any' })
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.reverse(id, dto.reason, user, scope);
  }
}

/* settings, holidays, tax role */
@Controller('delivery')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DlvAdminController {
  constructor(private readonly service: DlvAdminService) {}

  @Get('ops-settings')
  @RequirePermission('delivery.order.view', { scope: 'any' })
  settings() {
    return this.service.settings();
  }

  @Put('ops-settings')
  @RequirePermission('delivery.ops.configure', { scope: 'any' })
  update(
    @Body() dto: UpdateOpsSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.service.updateSettings(dto, user);
  }

  @Get('holidays')
  @RequirePermission('delivery.cycle.view', { scope: 'any' })
  holidays() {
    return this.service.holidays();
  }

  @Post('holidays')
  @RequirePermission('delivery.ops.configure', { scope: 'any' })
  addHoliday(@Body() dto: HolidayDto) {
    return this.service.addHoliday(dto);
  }

  @Delete('holidays/:date')
  @RequirePermission('delivery.ops.configure', { scope: 'any' })
  removeHoliday(@Param('date') date: string) {
    return this.service.removeHoliday(date);
  }

  @Get('providers/:id/tax-roles')
  @RequirePermission('delivery.cycle.view', { scope: 'any' })
  taxRoles(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.taxRoles(id);
  }

  @Post('providers/:id/tax-roles')
  @RequirePermission('delivery.tax_invoice.manage', { scope: 'any' })
  setTaxRole(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetTaxRoleDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.service.setTaxRole(id, dto, user);
  }
}
