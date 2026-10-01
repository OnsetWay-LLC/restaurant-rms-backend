import {
  Body,
  Controller,
  Delete,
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

import { DeleteAccountMappingQueryDto } from './dto/delete-account-mapping-query.dto';
import { SetAccountMappingDto } from './dto/set-account-mapping.dto';

import { MappingsService } from './mappings.service';

import type { AccountMappingView } from './mappings.types';

/*
 * FR-ACC-003 — system account mapping (restaurant-wide).
 */
@Controller('accounting/account-mappings')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MappingsController {
  constructor(private readonly mappingsService: MappingsService) {}

  @Get()
  @RequirePermission('acc.account-mapping.configure', { scope: 'tenant' })
  getMappings(): Promise<AccountMappingView[]> {
    return this.mappingsService.getMappings();
  }

  @Put(':mappingKey')
  @RequirePermission('acc.account-mapping.configure', { scope: 'tenant' })
  setMapping(
    @Param('mappingKey') mappingKey: string,
    @Body() dto: SetAccountMappingDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<AccountMappingView> {
    return this.mappingsService.setMapping(
      mappingKey,
      dto,
      currentUser.claims.sub,
    );
  }

  @Delete(':mappingKey')
  @RequirePermission('acc.account-mapping.configure', { scope: 'tenant' })
  deleteBranchOverride(
    @Param('mappingKey') mappingKey: string,
    @Query() query: DeleteAccountMappingQueryDto,
  ): Promise<AccountMappingView> {
    return this.mappingsService.deleteBranchOverride(
      mappingKey,
      query.branch_id,
    );
  }
}
