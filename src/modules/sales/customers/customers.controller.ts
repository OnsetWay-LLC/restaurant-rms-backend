import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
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
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { requireKey, setPageHeaders } from '../common/sal-paging';

import { SalCreditService } from './credit.service';
import {
  ContactDto,
  CreateSalCustomerDto,
  CreditOverrideDto,
  ListSalCustomersQueryDto,
  SetCreditLimitDto,
  UpdateContactDto,
  UpdateSalCustomerDto,
} from './customers.dto';
import { SalCustomersService } from './customers.service';

/*
 * FR-SAL-001 / FR-SAL-002 — corporate customers, contacts, credit limit.
 * A customer is shared by all branches, so permissions are checked at any
 * scope.
 */
@Controller('sales/customers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SalCustomersController {
  constructor(
    private readonly customers: SalCustomersService,
    private readonly credit: SalCreditService,
  ) {}

  @Get()
  @RequirePermission('sal.customer.view', { scope: 'any' })
  async list(
    @Query() query: ListSalCustomersQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.customers.list(query);

    setPageHeaders(res, result);

    return result;
  }

  @Post()
  @RequirePermission('sal.customer.create', { scope: 'any' })
  create(
    @Body() dto: CreateSalCustomerDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.customers.create(dto, user);
  }

  @Get(':id')
  @RequirePermission('sal.customer.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.customers.get(id);
  }

  @Patch(':id')
  @RequirePermission('sal.customer.update', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSalCustomerDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.customers.update(id, dto, user);
  }

  /* ----------------------------- contacts ------------------------- */

  @Get(':id/contacts')
  @RequirePermission('sal.customer.view', { scope: 'any' })
  contacts(@Param('id', ParseUUIDPipe) id: string) {
    return this.customers.listContacts(id);
  }

  @Post(':id/contacts')
  @RequirePermission('sal.customer.update', { scope: 'any' })
  addContact(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ContactDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.customers.addContact(id, dto, user);
  }

  @Patch(':id/contacts/:contactId')
  @RequirePermission('sal.customer.update', { scope: 'any' })
  updateContact(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('contactId', ParseUUIDPipe) contactId: string,
    @Body() dto: UpdateContactDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.customers.updateContact(id, contactId, dto, user);
  }

  @Delete(':id/contacts/:contactId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('sal.customer.update', { scope: 'any' })
  removeContact(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('contactId', ParseUUIDPipe) contactId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.customers.removeContact(id, contactId, user);
  }

  /* ------------------------------ credit -------------------------- */

  @Get(':id/credit-status')
  @RequirePermission('sal.customer.view', { scope: 'any' })
  creditStatus(@Param('id', ParseUUIDPipe) id: string) {
    return this.credit.status(id);
  }

  @Patch(':id/credit-limit')
  @RequirePermission('sal.credit_limit.manage', { scope: 'any' })
  setLimit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetCreditLimitDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.credit.setLimit(id, dto, user);
  }

  @Get(':id/credit-holds')
  @RequirePermission('sal.customer.view', { scope: 'any' })
  holds(@Param('id', ParseUUIDPipe) id: string) {
    return this.credit.listHolds(id);
  }

  @Post(':id/credit-holds/override')
  @RequirePermission('sal.credit_hold.override', { scope: 'any' })
  override(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreditOverrideDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.credit.createOverride(id, dto, requireKey(key), user);
  }
}
