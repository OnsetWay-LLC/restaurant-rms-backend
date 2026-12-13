import {
  Body,
  Controller,
  Get,
  Param,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { ListAccountMappingsQueryDto } from './dto/list-account-mappings-query.dto';
import { SetAccountMappingDto } from './dto/set-account-mapping.dto';

import { MappingsService } from './mappings.service';

import type { BookMappingsView } from './mappings.types';

/*
 * FR-ACC-003 + ACC-ENT — system accounts of a book.
 */
/* D20: the contract calls it /accounting/mappings; both paths work */
@Controller(['accounting/account-mappings', 'accounting/mappings'])
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MappingsController {
  constructor(private readonly mappingsService: MappingsService) {}

  @Get()
  @RequirePermission('acc.chart-of-accounts.view', { scope: 'any' })
  getMappings(
    @Query() query: ListAccountMappingsQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<BookMappingsView> {
    return this.mappingsService.getMappings(query.book_branch_id, currentUser);
  }

  @Put(':mappingKey')
  @RequirePermission('acc.account-mapping.configure', { scope: 'any' })
  setMapping(
    @Param('mappingKey') mappingKey: string,
    @Body() dto: SetAccountMappingDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<BookMappingsView> {
    return this.mappingsService.setMapping(mappingKey, dto, currentUser);
  }
}
