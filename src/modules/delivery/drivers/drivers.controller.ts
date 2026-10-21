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

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import type { DeleteOutcome } from '../../../common/database/hard-delete';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  AvailabilityDto,
  CloseShiftDto,
  CreateDriverDto,
  ListDriversQueryDto,
  ListShiftsQueryDto,
  StartShiftDto,
  UpdateDriverDto,
} from './dto/driver.dto';
import { DriversService } from './drivers.service';
import type { DriverList, DriverShift, DriverView } from './drivers.types';

/*
 * FR-DLV-003 — drivers. Branch users see and manage the drivers of
 * their branches.
 */
@Controller('delivery/drivers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DriversController {
  constructor(private readonly service: DriversService) {}

  @Get()
  @RequirePermission('delivery.driver.view', { scope: 'any' })
  list(
    @Query() query: ListDriversQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<DriverList> {
    return this.service.list(query, scope);
  }

  @Get(':id')
  @RequirePermission('delivery.driver.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<DriverView> {
    return this.service.get(id, scope);
  }

  @Post()
  @RequirePermission('delivery.driver.manage', { scope: 'any' })
  create(
    @Body() dto: CreateDriverDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DriverView> {
    return this.service.create(dto, scope, user.claims.sub);
  }

  @Patch(':id')
  @RequirePermission('delivery.driver.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDriverDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DriverView> {
    return this.service.update(id, dto, scope, user.claims.sub);
  }

  @Delete(':id')
  @RequirePermission('delivery.driver.manage', { scope: 'any' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DeleteOutcome> {
    return this.service.remove(id, scope, user.claims.sub);
  }

  @Post(':id/restore')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.driver.manage', { scope: 'any' })
  restore(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DriverView> {
    return this.service.restore(id, scope, user.claims.sub);
  }

  @Patch(':id/availability')
  @RequirePermission('delivery.driver.shift.manage', { scope: 'any' })
  availability(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AvailabilityDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DriverView> {
    return this.service.setAvailability(id, dto, scope, user.claims.sub);
  }

  @Get(':id/shifts')
  @RequirePermission('delivery.driver.view', { scope: 'any' })
  shifts(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListShiftsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<DriverShift[]> {
    return this.service.shifts(id, query, scope);
  }

  @Post(':id/shifts')
  @RequirePermission('delivery.driver.shift.manage', { scope: 'any' })
  startShift(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StartShiftDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DriverView> {
    return this.service.startShift(id, dto, scope, user.claims.sub);
  }

  @Post(':id/shifts/:shiftId/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.driver.shift.manage', { scope: 'any' })
  closeShift(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('shiftId', ParseUUIDPipe) shiftId: string,
    @Body() dto: CloseShiftDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DriverView> {
    return this.service.closeShift(id, shiftId, dto, scope, user.claims.sub);
  }
}
