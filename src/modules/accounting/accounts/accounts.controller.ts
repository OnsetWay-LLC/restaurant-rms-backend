import {
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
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
import { ListAccountsQueryDto } from './dto/list-accounts-query.dto';
import { NextCodeQueryDto } from './dto/next-code-query.dto';
import { UpdateAccountDto } from './dto/update-account.dto';

import { AccountsService } from './accounts.service';

import type { Account, AccountTreeNode, BookTree } from './accounts.types';

/*
 * FR-ACC-001 / 002 + ACC-ENT — the chart of every entity (book).
 * The book of each request is checked in the service (scope 'any').
 */
@Controller('accounting/accounts')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class AccountsController {
  constructor(private readonly accountsService: AccountsService) {}

  @Get()
  @RequirePermission('acc.chart-of-accounts.view', { scope: 'any' })
  getAccounts(
    @Query() query: ListAccountsQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<Account[] | AccountTreeNode[] | BookTree[]> {
    return this.accountsService.getAccounts(query, currentUser);
  }

  @Get('next-code')
  @RequirePermission('acc.chart-of-accounts.configure', { scope: 'any' })
  getNextCode(
    @Query() query: NextCodeQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<{ code: string }> {
    return this.accountsService.getNextCode(
      query.parent_account_id,
      currentUser,
    );
  }

  @Get(':id')
  @RequirePermission('acc.chart-of-accounts.view', { scope: 'any' })
  getAccount(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<Account> {
    return this.accountsService.getAccount(id, currentUser);
  }

  @Post()
  @RequirePermission('acc.chart-of-accounts.configure', { scope: 'any' })
  createAccount(
    @Body() dto: CreateAccountDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<Account> {
    return this.accountsService.createAccount(dto, currentUser);
  }

  /*
   * Rename: acc.chart-of-accounts.configure · (de)activate: the CFO
   * (acc.chart-of-accounts.deactivate) · mother link: the mother's
   * accountant. Checked in the service.
   */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('acc.chart-of-accounts.configure', { scope: 'any' })
  deleteAccount(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<void> {
    return this.accountsService.deleteAccount(id, currentUser);
  }

  @Patch(':id')
  @RequirePermission('acc.chart-of-accounts.view', { scope: 'any' })
  updateAccount(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAccountDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<Account> {
    return this.accountsService.updateAccount(id, dto, currentUser);
  }
}
