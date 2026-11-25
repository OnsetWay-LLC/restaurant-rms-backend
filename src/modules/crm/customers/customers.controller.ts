import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import {
  CreateCustomerDto,
  ListCustomersQueryDto,
  LookupCustomerQueryDto,
  UpdateCustomerDto,
} from '../dto/customer.dto';

import { CustomersService } from './customers.service';

/*
 * FR-CRM-001 / FR-CRM-010 — customer files. The customer is shared by all
 * branches, so the permissions are checked at any scope.
 */
@Controller('customers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CustomersController {
  constructor(private readonly customers: CustomersService) {}

  @Get()
  @RequirePermission('crm.customer.view', { scope: 'any' })
  list(@Query() query: ListCustomersQueryDto) {
    return this.customers.list(query);
  }

  /* quick lookup by phone (cashier) — any phone format */
  @Get('lookup')
  @RequirePermission('crm.customer.view', { scope: 'any' })
  lookup(@Query() query: LookupCustomerQueryDto) {
    return this.customers.lookupByPhone(query.phone);
  }

  @Get(':id')
  @RequirePermission('crm.customer.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.customers.get(id);
  }

  @Post()
  @RequirePermission('crm.customer.create', { scope: 'any' })
  create(
    @Body() dto: CreateCustomerDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.customers.create(dto, user);
  }

  @Patch(':id')
  @RequirePermission('crm.customer.update', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCustomerDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.customers.update(id, dto, user);
  }
}
