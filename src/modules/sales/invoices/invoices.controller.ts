import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Patch,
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
  CollectionActivityDto,
  CreateInvoiceDto,
  ListInvoicesQueryDto,
  OverdueQueryDto,
  UpdateInvoiceDto,
  VoidDocumentDto,
  WriteOffDto,
} from './invoices.dto';
import { SalInvoicesService } from './invoices.service';

/* FR-SAL-003 / FR-SAL-004 — corporate sales invoices and their collection */
@Controller('sales/invoices')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SalInvoicesController {
  constructor(private readonly invoices: SalInvoicesService) {}

  @Get()
  @RequirePermission('sal.invoice.view', { scope: 'any' })
  async list(
    @Query() query: ListInvoicesQueryDto,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.invoices.list(query, scope);

    setPageHeaders(res, result);

    return result;
  }

  @Post()
  @RequirePermission('sal.invoice.create', { scope: 'any' })
  create(
    @Body() dto: CreateInvoiceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.invoices.create(dto, user, scope);
  }

  /* before ":id" so "overdue" is not read as an id */
  @Get('overdue')
  @RequirePermission('sal.collection.manage', { scope: 'any' })
  async overdue(
    @Query() query: OverdueQueryDto,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.invoices.overdue(query, scope);

    setPageHeaders(res, result);

    return result;
  }

  @Get(':id')
  @RequirePermission('sal.invoice.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.invoices.get(id, scope);
  }

  @Patch(':id')
  @RequirePermission('sal.invoice.create', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateInvoiceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.invoices.update(id, dto, user, scope);
  }

  @Post(':id/actions/submit')
  @RequirePermission('sal.invoice.create', { scope: 'any' })
  submit(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.invoices.submit(id, user, scope);
  }

  @Post(':id/actions/approve')
  @RequirePermission('sal.invoice.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.invoices.approve(id, user, scope);
  }

  @Post(':id/actions/post')
  @RequirePermission('sal.invoice.post', { scope: 'any' })
  post(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.invoices.post(id, requireKey(key), user, scope);
  }

  @Post(':id/actions/cancel')
  @RequirePermission('sal.invoice.cancel', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.invoices.cancel(id, user, scope);
  }

  @Post(':id/actions/void')
  @RequirePermission('sal.invoice.void', { scope: 'any' })
  voidInvoice(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidDocumentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.invoices.voidInvoice(id, dto, user, scope);
  }

  @Post(':id/actions/write-off')
  @RequirePermission('sal.invoice.write_off', { scope: 'any' })
  writeOff(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: WriteOffDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.invoices.writeOff(id, dto.reason, user, scope);
  }

  @Get(':id/collection-activities')
  @RequirePermission('sal.collection.manage', { scope: 'any' })
  activities(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.invoices.activities(id, scope);
  }

  @Post(':id/collection-activities')
  @RequirePermission('sal.collection.manage', { scope: 'any' })
  addActivity(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CollectionActivityDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.invoices.addActivity(id, dto, user, scope);
  }
}
