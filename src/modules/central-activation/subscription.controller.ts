import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  ActOnLimitRequestDto,
  CreateLimitRequestDto,
  LIMIT_RESOURCES,
  PortalSessionDto,
} from './dto/subscription.dto';
import { SubscriptionService } from './subscription.service';

/*
 * The owner's subscription screen: limit requests (more / fewer users,
 * branches, warehouses), renewal and plan change through the Central
 * portal, and "refresh now". GET /license/status shows the state.
 */
@Controller('subscription')
@UseGuards(JwtAuthGuard, PermissionGuard)
@RequirePermission('subscription.manage', { scope: 'tenant' })
export class SubscriptionController {
  constructor(private readonly subscription: SubscriptionService) {}

  @Get('limit-requests')
  list() {
    return this.subscription.listLimitRequests();
  }

  @Post('limit-requests')
  create(
    @CurrentUser() user: AuthenticatedUserContext,
    @Body() dto: CreateLimitRequestDto,
  ) {
    return this.subscription.createLimitRequest(user.claims.sub, dto);
  }

  @Post('limit-requests/:id/:action')
  @HttpCode(200)
  act(
    @CurrentUser() user: AuthenticatedUserContext,
    @Param('id', ParseIntPipe) id: number,
    @Param('action') action: string,
    @Body() dto: ActOnLimitRequestDto,
  ) {
    return this.subscription.actOnLimitRequest(
      user.claims.sub,
      id,
      action,
      dto,
    );
  }

  /* The items an owner can choose to keep when lowering a limit. */
  @Get('keep-candidates')
  keepCandidates(@Query('resource') resource: string) {
    if (!(LIMIT_RESOURCES as readonly string[]).includes(resource)) {
      throw new BadRequestException({
        code: 'INVALID_RESOURCE',
        message: 'resource must be users, branches or warehouses.',
      });
    }

    return this.subscription.keepCandidates(
      resource as (typeof LIMIT_RESOURCES)[number],
    );
  }

  @Post('portal-session')
  @HttpCode(200)
  portalSession(
    @CurrentUser() user: AuthenticatedUserContext,
    @Body() dto: PortalSessionDto,
  ) {
    return this.subscription.portalSession(user.claims.sub, dto);
  }

  @Post('refresh')
  @HttpCode(200)
  refresh() {
    return this.subscription.refreshNow();
  }
}
