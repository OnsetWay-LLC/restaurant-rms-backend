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

import { CreateAccountDto } from './dto/create-account.dto';
import { InitializeChartDto } from './dto/initialize-chart.dto';
import { ListAccountsQueryDto } from './dto/list-accounts-query.dto';
import { NextCodeQueryDto } from './dto/next-code-query.dto';
import { UpdateAccountDto } from './dto/update-account.dto';

import { AccountsService } from './accounts.service';

import type { Account, AccountTreeNode, ChartStatus } from './accounts.types';

/*
 * FR-ACC-001 / 002 — chart of accounts (restaurant-wide).
 */
@Controller('accounting/accounts')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class AccountsController {
  constructor(private readonly accountsService: AccountsService) {}

  @Get()
  @RequirePermission('acc.chart-of-accounts.view', { scope: 'tenant' })
  getAccounts(
    @Query() query: ListAccountsQueryDto,
  ): Promise<Account[] | AccountTreeNode[]> {
    return this.accountsService.getAccounts(query);
  }

  /*
   * Must be declared before ':id'.
   */
  @Get('status')
  @RequirePermission('acc.chart-of-accounts.view', { scope: 'tenant' })
  getChartStatus(): Promise<ChartStatus> {
    return this.accountsService.getChartStatus();
  }

  @Post('initialize')
  @RequirePermission('acc.chart-of-accounts.configure', { scope: 'tenant' })
  initializeChart(
    @Body() dto: InitializeChartDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<ChartStatus> {
    return this.accountsService.initializeChart(dto, currentUser.claims.sub);
  }

  @Get('next-code')
  @RequirePermission('acc.chart-of-accounts.configure', { scope: 'tenant' })
  getNextCode(@Query() query: NextCodeQueryDto): Promise<{ code: string }> {
    return this.accountsService.getNextCode(query.parent_account_id);
  }

  @Get(':id')
  @RequirePermission('acc.chart-of-accounts.view', { scope: 'tenant' })
  getAccount(@Param('id', ParseUUIDPipe) id: string): Promise<Account> {
    return this.accountsService.getAccount(id);
  }

  @Post()
  @RequirePermission('acc.chart-of-accounts.configure', { scope: 'tenant' })
  createAccount(
    @Body() dto: CreateAccountDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<Account> {
    return this.accountsService.createAccount(dto, currentUser.claims.sub);
  }

  @Patch(':id')
  @RequirePermission('acc.chart-of-accounts.configure', { scope: 'tenant' })
  updateAccount(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAccountDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<Account> {
    return this.accountsService.updateAccount(id, dto, currentUser.claims.sub);
  }
}
