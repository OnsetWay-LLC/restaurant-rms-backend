import {
  Body,
  Controller,
  Get,
  Headers,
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

import {
  CreateTerminalDto,
  ListTerminalsQueryDto,
  PairingCodeDto,
  RenameTerminalDto,
  RevokeTerminalDto,
} from './dto/terminal.dto';
import { TerminalsService } from './terminals.service';

/* POS-0 — register, list, rotate and revoke POS terminals. */
@Controller('pos/terminals')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TerminalsController {
  constructor(private readonly terminals: TerminalsService) {}

  @Get()
  @RequirePermission('pos.terminal.view', { scope: 'any' })
  list(
    @Query() query: ListTerminalsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.terminals.list(query, scope);
  }

  @Get(':id')
  @RequirePermission('pos.terminal.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.terminals.get(id, scope);
  }

  /* returns device_token once — the terminal must store it */
  @Post()
  @RequirePermission('pos.terminal.manage', {
    scope: 'branch',
    branchKey: 'branch_id',
    branchSource: 'body',
  })
  create(
    @Body() dto: CreateTerminalDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.terminals.create(dto, user);
  }

  /* C16 */
  @Patch(':id')
  @RequirePermission('pos.terminal.manage', { scope: 'any' })
  rename(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RenameTerminalDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.terminals.rename(id, dto, user, scope);
  }

  /* C20: a 6-digit pairing code for a new device (10 minutes, one use) */
  @Post(':id/pairing-code')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.terminal.manage', { scope: 'any' })
  pairingCode(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PairingCodeDto,
    @Headers('origin') origin: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.terminals.createPairingCode(id, dto, user, scope, origin);
  }

  @Post(':id/actions/rotate-token')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.terminal.manage', { scope: 'any' })
  rotateToken(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.terminals.rotateToken(id, scope);
  }

  @Post(':id/actions/revoke')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.terminal.manage', { scope: 'any' })
  revoke(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RevokeTerminalDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.terminals.revoke(id, dto, user, scope);
  }
}
