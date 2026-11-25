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

import { NtfChannelsService } from './channels/ntf-channels.service';
import type {
  ChannelTestResult,
  ChannelView,
} from './channels/ntf-channels.service';
import { NtfDeliveryService } from './channels/ntf-delivery.service';
import type {
  DeliveryPage,
  DeliveryRow,
  DeliveryRunResult,
} from './channels/ntf-delivery.service';
import { NtfDevicesService } from './channels/ntf-devices.service';
import type { PushDeviceView } from './channels/ntf-devices.service';
import {
  ListDeliveriesQueryDto,
  RegisterDeviceDto,
  TestChannelDto,
  UpdateChannelDto,
} from './dto/ntf-channels.dto';

/*
 * Z2_FIN - e-mail / push channel settings and the delivery queue (admin).
 * Permission: ntf.settings.configure (tenant).
 */
@Controller('notifications')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class NotificationsChannelsController {
  constructor(
    private readonly channels: NtfChannelsService,
    private readonly deliveries: NtfDeliveryService,
  ) {}

  @Get('channels')
  @RequirePermission('ntf.settings.configure', { scope: 'tenant' })
  list(): Promise<ChannelView[]> {
    return this.channels.list();
  }

  @Put('channels/:channel')
  @RequirePermission('ntf.settings.configure', { scope: 'tenant' })
  update(
    @Param('channel') channel: string,
    @Body() dto: UpdateChannelDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ChannelView> {
    return this.channels.update(channel, dto, user.claims.sub);
  }

  @Post('channels/:channel/test')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ntf.settings.configure', { scope: 'tenant' })
  test(
    @Param('channel') channel: string,
    @Body() dto: TestChannelDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ChannelTestResult> {
    return this.channels.test(channel, dto, user.claims.sub);
  }

  @Get('deliveries')
  @RequirePermission('ntf.settings.configure', { scope: 'tenant' })
  listDeliveries(
    @Query() query: ListDeliveriesQueryDto,
  ): Promise<DeliveryPage> {
    return this.deliveries.list(query);
  }

  @Post('deliveries/actions/process')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ntf.settings.configure', { scope: 'tenant' })
  process(): Promise<DeliveryRunResult> {
    return this.deliveries.process();
  }

  @Post('deliveries/:id/actions/retry')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ntf.settings.configure', { scope: 'tenant' })
  retry(@Param('id', ParseUUIDPipe) id: string): Promise<DeliveryRow> {
    return this.deliveries.retry(id);
  }
}

/* Z2_FIN - the signed-in user's own push devices (no permission, like the inbox) */
@Controller('notifications/devices')
@UseGuards(JwtAuthGuard)
export class NotificationsDevicesController {
  constructor(private readonly devices: NtfDevicesService) {}

  @Get()
  list(
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PushDeviceView[]> {
    return this.devices.list(user.claims.sub);
  }

  @Post()
  register(
    @Body() dto: RegisterDeviceDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PushDeviceView> {
    return this.devices.register(user.claims.sub, dto);
  }

  @Delete(':id')
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ deleted: true }> {
    return this.devices.remove(user.claims.sub, id);
  }
}
