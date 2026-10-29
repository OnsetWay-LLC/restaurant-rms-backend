import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { DeliveryBranchAccounts } from '../../accounting/delivery-accounts/delivery-accounts.types';
import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import type { DeleteOutcome } from '../../../common/database/hard-delete';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  CreateProviderDto,
  ListProvidersQueryDto,
  ProviderBranchAccountsDto,
  ProviderBranchesDto,
  ProviderCredentialsDto,
  ProviderTermsDto,
  UpdateProviderDto,
} from './dto/provider.dto';
import { TENANT_SCOPE } from '../delivery.db';

import { ProvidersService } from './providers.service';
import type {
  ProviderList,
  ProviderTerms,
  ProviderView,
} from './providers.types';

/*
 * FR-DLV-009 — delivery companies. Set up by the head office; branch
 * users read the companies of their branches.
 */
@Controller('delivery/providers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ProvidersController {
  constructor(private readonly service: ProvidersService) {}

  @Get()
  @RequirePermission('delivery.provider.view', { scope: 'any' })
  list(
    @Query() query: ListProvidersQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ProviderList> {
    return this.service.list(query, scope);
  }

  @Get(':id')
  @RequirePermission('delivery.provider.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ProviderView> {
    return this.service.get(id, scope);
  }

  @Post()
  @RequirePermission('delivery.provider.manage', { scope: 'tenant' })
  create(
    @Body() dto: CreateProviderDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ProviderView> {
    return this.service.create(dto, TENANT_SCOPE, user.claims.sub);
  }

  @Patch(':id')
  @RequirePermission('delivery.provider.manage', { scope: 'tenant' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProviderDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ProviderView> {
    return this.service.update(id, dto, TENANT_SCOPE, user.claims.sub);
  }

  @Delete(':id')
  @RequirePermission('delivery.provider.manage', { scope: 'tenant' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DeleteOutcome> {
    return this.service.remove(id, user.claims.sub);
  }

  @Post(':id/restore')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.provider.manage', { scope: 'tenant' })
  restore(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ProviderView> {
    return this.service.restore(id, TENANT_SCOPE, user.claims.sub);
  }

  @Put(':id/branches')
  @RequirePermission('delivery.provider.manage', { scope: 'tenant' })
  setBranches(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ProviderBranchesDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ProviderView> {
    return this.service.setBranches(id, dto, TENANT_SCOPE, user.claims.sub);
  }

  /*
   * ACC-ENT — the company's accounts in each branch chart.
   */
  @Get(':id/accounts')
  @RequirePermission('delivery.provider.view', { scope: 'any' })
  accounts(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<DeliveryBranchAccounts[]> {
    return this.service.accounts(id);
  }

  @Put(':id/accounts/:branchId')
  @RequirePermission('delivery.provider.manage', { scope: 'tenant' })
  setAccounts(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: ProviderBranchAccountsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DeliveryBranchAccounts[]> {
    return this.service.setAccounts(id, branchId, dto, user.claims.sub);
  }

  @Get(':id/terms')
  @RequirePermission('delivery.provider.view', { scope: 'any' })
  terms(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ProviderTerms[]> {
    return this.service.terms(id, scope);
  }

  @Post(':id/terms')
  @RequirePermission('delivery.provider.manage', { scope: 'tenant' })
  addTerms(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ProviderTermsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ProviderTerms[]> {
    return this.service.addTerms(id, dto, TENANT_SCOPE, user.claims.sub);
  }

  @Delete(':id/terms/:termsId')
  @RequirePermission('delivery.provider.manage', { scope: 'tenant' })
  removeTerms(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('termsId', ParseUUIDPipe) termsId: string,
  ): Promise<ProviderTerms[]> {
    return this.service.removeTerms(id, termsId, TENANT_SCOPE);
  }

  /*
   * The values are never returned (masked "••••••1234").
   */
  @Put(':id/credentials')
  @RequirePermission('delivery.provider.credentials.manage', {
    scope: 'tenant',
  })
  setCredentials(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ProviderCredentialsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ProviderView> {
    return this.service.setCredentials(id, dto, TENANT_SCOPE, user.claims.sub);
  }
}
