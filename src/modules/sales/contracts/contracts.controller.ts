import {
  Body,
  Controller,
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

import {
  CreateContractDto,
  GenerateInvoiceDto,
  ListContractsQueryDto,
  MilestoneEventDto,
} from './contracts.dto';
import { ContractsService } from './contracts.service';

/* FR-SAL-007 — catering contract billing */
@Controller('sales/contracts')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ContractsController {
  constructor(private readonly contracts: ContractsService) {}

  @Get()
  @RequirePermission('sal.contract.view', { scope: 'any' })
  async list(
    @Query() query: ListContractsQueryDto,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.contracts.list(query, scope);

    setPageHeaders(res, result);

    return result;
  }

  @Get(':id')
  @RequirePermission('sal.contract.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.contracts.get(id, scope);
  }

  @Post()
  @RequirePermission('sal.contract.create', { scope: 'any' })
  create(
    @Body() dto: CreateContractDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.contracts.create(dto, user, scope);
  }

  @Post(':id/complete')
  @RequirePermission('sal.contract.create', { scope: 'any' })
  complete(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.contracts.setStatus(id, 'completed', user, scope);
  }

  @Post(':id/cancel')
  @RequirePermission('sal.contract.create', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.contracts.setStatus(id, 'cancelled', user, scope);
  }

  @Post(':id/actions/generate-invoice')
  @RequirePermission('sal.invoice.create', { scope: 'any' })
  generate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: GenerateInvoiceDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.contracts.generateInvoice(
      id,
      dto,
      requireKey(key),
      user,
      scope,
    );
  }

  @Post(':id/milestone-events')
  @RequirePermission('sal.invoice.create', { scope: 'any' })
  milestoneEvent(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MilestoneEventDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.contracts.milestoneEvent(id, dto, user, scope);
  }
}
