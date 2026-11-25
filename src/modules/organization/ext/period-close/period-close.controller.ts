import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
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
import {
  ClosePeriodBranchDto,
  ListPeriodClosuresQueryDto,
  PeriodTreeQueryDto,
  ReopenPeriodBranchDto,
} from '../dto/org-ext.dto';

import { PeriodClosureService } from './period-close.service';
import type {
  AdjustmentsReport,
  ClosureNode,
  ClosureView,
} from './period-close.service';

/*
 * FR-ORG-016 / FR-ORG-017 / BR-ORG-13..15 - hierarchical period close.
 * The permission here is the entry check; the per-branch check
 * (org.period.close / org.period.reopen) is made in the service.
 * "tree" is declared before ":id".
 */
@Controller('organization/accounting-periods')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PeriodClosureController {
  constructor(private readonly closures: PeriodClosureService) {}

  @Get()
  @RequirePermission('org.period.view', { scope: 'any' })
  list(
    @Query() query: ListPeriodClosuresQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ClosureView[]> {
    return this.closures.list(query, scope);
  }

  @Get('tree')
  @RequirePermission('org.period.view', { scope: 'any' })
  tree(
    @Query() query: PeriodTreeQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ClosureNode[]> {
    return this.closures.tree(query.period_id, scope);
  }

  @Get(':id')
  @RequirePermission('org.period.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ClosureView> {
    return this.closures.get(id, scope);
  }

  @Get(':id/adjustments')
  @RequirePermission('org.period.view', { scope: 'any' })
  adjustments(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AdjustmentsReport> {
    return this.closures.adjustments(id, scope);
  }

  @Post(':id/actions/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.period.close', { scope: 'any' })
  close(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ClosePeriodBranchDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ClosureView> {
    return this.closures.close(id, dto, user);
  }

  @Post(':id/actions/reopen')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.period.reopen', { scope: 'any' })
  reopen(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReopenPeriodBranchDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ClosureView> {
    return this.closures.reopen(id, dto, user);
  }
}
