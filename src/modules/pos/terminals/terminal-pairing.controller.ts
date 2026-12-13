import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { PairDto } from './dto/terminal.dto';
import { TerminalsService } from './terminals.service';

/*
 * C20/C21 - public routes of a device: pair with a code, ask who I am.
 * Registered BEFORE TerminalsController so "me" is not read as ":id".
 */
@Controller('pos/terminals')
export class TerminalPairingController {
  constructor(private readonly terminals: TerminalsService) {}

  @Post('pair')
  @HttpCode(HttpStatus.OK)
  pair(
    @Body() dto: PairDto,
    @Ip() ip: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');

    return this.terminals.pair(dto.code, ip || null);
  }

  @Get('me')
  me(
    @Headers('x-device-token') deviceToken: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');

    return this.terminals.me(deviceToken);
  }
}

/* C15: the stored link of a kiosk (permission pos.terminal.manage) */
@Controller('pos/kiosk/devices')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class KioskLinkController {
  constructor(private readonly terminals: TerminalsService) {}

  @Get(':terminalId/pair-link')
  @RequirePermission('pos.terminal.manage', { scope: 'any' })
  pairLink(
    @Param('terminalId', ParseUUIDPipe) terminalId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Ip() ip: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');

    return this.terminals.kioskPairLink(terminalId, user, scope, ip || null);
  }
}
