import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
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
import { requireKey, setPageHeaders } from '../common/sal-paging';

import { AllocationsService } from './allocations.service';
import {
  AutoMatchDto,
  CreateAllocationDto,
  ListAllocationsQueryDto,
  VoidAllocationDto,
} from './allocations.dto';

/* FR-SAL-011 — payment allocation */
@Controller('sales/payment-allocations')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class AllocationsController {
  constructor(private readonly allocations: AllocationsService) {}

  @Get()
  @RequirePermission('sal.payment_allocation.view', { scope: 'any' })
  async list(
    @Query() query: ListAllocationsQueryDto,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.allocations.list(query, scope);

    setPageHeaders(res, result);

    return result;
  }

  @Post()
  @RequirePermission('sal.payment_allocation.manage', { scope: 'any' })
  create(
    @Body() dto: CreateAllocationDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.allocations.create(dto, requireKey(key), user, scope);
  }

  @Post('auto-match')
  @RequirePermission('sal.payment_allocation.manage', { scope: 'any' })
  autoMatch(
    @Body() dto: AutoMatchDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.allocations.autoMatch(dto, requireKey(key), user, scope);
  }

  /* undone logically (voided_at), never deleted */
  @Delete(':id')
  @RequirePermission('sal.payment_allocation.manage', { scope: 'any' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidAllocationDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.allocations.void(id, dto.reason, user, scope);
  }
}
