import {
  Body,
  Controller,
  Get,
  ParseUUIDPipe,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { GuidesService } from './guides.service';
import { SetupStatusService } from './setup-status.service';

/*
 * G1: the caller's own guide progress (no permission code; the user id always
 * comes from the token). G2: one request for the "set up your restaurant" steps.
 */
@Controller()
@UseGuards(JwtAuthGuard, PermissionGuard)
export class GuidesController {
  constructor(
    private readonly guides: GuidesService,
    private readonly setup: SetupStatusService,
  ) {}

  @Get('me/guides')
  async get(@CurrentUser() user: AuthenticatedUserContext) {
    return { data: await this.guides.get(user.claims.sub) };
  }

  @Put('me/guides')
  async put(
    @CurrentUser() user: AuthenticatedUserContext,
    @Body() body: unknown,
  ) {
    return { data: await this.guides.put(user.claims.sub, body) };
  }

  @Get('setup/status')
  status(
    @Query('branch_id', new ParseUUIDPipe({ optional: true }))
    branchId?: string,
    @Query('scope') scope?: string,
  ) {
    return this.setup.status(branchId ?? null, scope ?? null);
  }
}
