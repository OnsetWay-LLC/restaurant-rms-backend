import {
  Body,
  Controller,
  Delete,
  Headers,
  HttpCode,
  HttpStatus,
  Get,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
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

import { IsUUID } from 'class-validator';

import {
  ApproveDto,
  PinLoginDto,
  SetOwnPinDto,
  SetPinDto,
} from './dto/pos-auth.dto';
import { PosAuthService } from './pos-auth.service';

/*
 * FR-POS-021 — PIN sign-in and approvals on a registered terminal.
 * These two routes are public on purpose: the caller proves itself with
 * the terminal's X-Device-Token plus the PIN.
 */
@Controller('pos/auth')
export class PosAuthController {
  constructor(private readonly posAuth: PosAuthService) {}

  @Post('pin-login')
  @HttpCode(HttpStatus.OK)
  pinLogin(
    @Headers('x-device-token') deviceToken: string | undefined,
    @Body() dto: PinLoginDto,
    @Ip() ip: string,
  ) {
    return this.posAuth.pinLogin(deviceToken, dto, ip || null);
  }

  @Post('approve')
  @HttpCode(HttpStatus.OK)
  approve(
    @Headers('x-device-token') deviceToken: string | undefined,
    @Body() dto: ApproveDto,
    @Ip() ip: string,
  ) {
    return this.posAuth.approve(deviceToken, dto, ip || null);
  }

  /* the signed-in user sets their own PIN (current password required) */
  @Put('pin')
  @UseGuards(JwtAuthGuard)
  setOwnPin(
    @Body() dto: SetOwnPinDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.posAuth.setOwnPin(dto.pin, dto.password, user);
  }
}

/* a manager sets or clears the PIN of a staff member */
@Controller('pos/users/:userId/pin')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PosPinManagementController {
  constructor(private readonly posAuth: PosAuthService) {}

  @Put()
  @RequirePermission('pos.pin.manage', { scope: 'any' })
  set(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: SetPinDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.posAuth.setPinForUser(userId, dto.pin, user);
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('pos.pin.manage', { scope: 'any' })
  async clear(
    @Param('userId', ParseUUIDPipe) userId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<void> {
    await this.posAuth.clearPin(userId, user);
  }
}

class PinsQueryDto {
  @IsUUID()
  branch_id!: string;
}

/* C22: the manager sees who can sign in with a PIN and why not */
@Controller('pos/pins')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PosPinListController {
  constructor(private readonly posAuth: PosAuthService) {}

  @Get()
  @RequirePermission('pos.pin.manage', { scope: 'any' })
  list(@Query() query: PinsQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.posAuth.listPins(query.branch_id, scope);
  }
}
