import {
  Body,
  Controller,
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

import type { AuthenticatedUserContext } from '../../../../auth/authenticated-user.types';
import type { DataScope } from '../../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../../auth/guards/permission.guard';
import { BranchQueryDto } from '../dto/qr-admin.dto';

import {
  KioskCardResultDto,
  KioskRefundResolveDto,
  KioskStaffCancelDto,
  ListKioskOrdersQueryDto,
  UpdateKioskDeviceDto,
} from './dto/kiosk.dto';
import { KioskService } from './kiosk.service';

/* Q1 - staff side of the kiosk: orders, card result from the terminal bridge, card reader per kiosk. */
@Controller('pos/kiosk')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class KioskAdminController {
  constructor(private readonly kiosk: KioskService) {}

  @Get('orders')
  @RequirePermission('pos.kiosk.view', { scope: 'any' })
  list(
    @Query() query: ListKioskOrdersQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kiosk.list(query, user, scope);
  }

  @Post('orders/:id/card-result')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.kiosk.manage', { scope: 'any' })
  cardResult(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KioskCardResultDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kiosk.cardResult(id, dto, user, scope);
  }

  @Post('orders/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.kiosk.manage', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KioskStaffCancelDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kiosk.staffCancel(id, dto.reason, user, scope);
  }

  /* X1_REMAINING: retry the automatic refund of a card approved after the cancel */
  @Post('orders/:id/refund-retry')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.kiosk.manage', { scope: 'any' })
  retryRefund(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kiosk.retryRefund(id, user, scope);
  }

  /* X1_REMAINING: the manager refunded the card by hand */
  @Post('orders/:id/refund-resolved')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.kiosk.manage', { scope: 'any' })
  resolveRefund(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KioskRefundResolveDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kiosk.resolveRefund(id, dto, user, scope);
  }

  @Get('devices')
  @RequirePermission('pos.kiosk.view', { scope: 'any' })
  devices(
    @Query() query: BranchQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kiosk.devices(query.branch_id, user, scope);
  }

  @Put('devices/:terminalId')
  @RequirePermission('pos.kiosk.manage', { scope: 'any' })
  updateDevice(
    @Param('terminalId', ParseUUIDPipe) terminalId: string,
    @Body() dto: UpdateKioskDeviceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kiosk.updateDevice(terminalId, dto, user, scope);
  }
}
