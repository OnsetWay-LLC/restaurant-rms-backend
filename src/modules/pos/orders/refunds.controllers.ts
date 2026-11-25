import {
  Body,
  Controller,
  Get,
  Headers,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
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
import { PosIdempotencyService } from '../common/pos-idempotency.service';

import { CreateRefundDto, ListRefundsQueryDto } from './dto/refund.dto';
import { RefundsService } from './refunds.service';

/* POS-1d — refunds (credit notes) after payment. */
@Controller('pos/orders')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class OrderRefundsController {
  constructor(
    private readonly refunds: RefundsService,
    private readonly idempotency: PosIdempotencyService,
  ) {}

  /* the permission is checked inside: without it a manager PIN approves */
  @Post(':id/refunds')
  @RequirePermission('pos.invoice.view', { scope: 'any' })
  create(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateRefundDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Ip() ip: string,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      'pos.refund.create',
      user.claims.sub,
      { id, ...dto },
      () => this.refunds.create(id, dto, user, scope, ip),
    );
  }

  @Get(':id/refunds')
  @RequirePermission('pos.invoice.view', { scope: 'any' })
  listForOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.refunds.listForOrder(id, user, scope);
  }
}

@Controller('pos/refunds')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RefundsController {
  constructor(private readonly refunds: RefundsService) {}

  @Get()
  @RequirePermission('pos.invoice.view', { scope: 'any' })
  list(
    @Query() query: ListRefundsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.refunds.list(query, scope);
  }

  @Get(':id')
  @RequirePermission('pos.invoice.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.refunds.get(id, user, scope);
  }
}
