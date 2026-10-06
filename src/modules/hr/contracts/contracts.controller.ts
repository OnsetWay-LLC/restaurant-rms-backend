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

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CreateContractDto } from './dto/create-contract.dto';
import { ExpiringContractsQueryDto } from './dto/expiring-contracts-query.dto';
import { RenewContractDto } from './dto/renew-contract.dto';
import { TerminateContractDto } from './dto/terminate-contract.dto';

import { ContractsService } from './contracts.service';

/*
 * FR-HRM-003 — employment contracts.
 */
@Controller('hr')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ContractsController {
  constructor(private readonly contractsService: ContractsService) {}

  @Post('employees/:id/contracts')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('hr.contract.create', { scope: 'any' })
  createContract(
    @Param('id', ParseUUIDPipe)
    employeeId: string,

    @Body()
    dto: CreateContractDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.contractsService.createContract(
      employeeId,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  @Get('employees/:id/contracts')
  @RequirePermission('hr.contract.view', { scope: 'any' })
  getEmployeeContracts(
    @Param('id', ParseUUIDPipe)
    employeeId: string,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.contractsService.getEmployeeContracts(employeeId, scope);
  }

  /*
   * Declared before contracts/:id so "expiring" is not read as an id.
   */
  @Get('contracts/expiring')
  @RequirePermission('hr.contract.view', { scope: 'any' })
  getExpiring(
    @Query()
    query: ExpiringContractsQueryDto,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.contractsService.getExpiring(query, scope);
  }

  @Get('contracts/:id')
  @RequirePermission('hr.contract.view', { scope: 'any' })
  getContract(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.contractsService.getContract(id, scope);
  }

  @Post('contracts/:id/renew')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('hr.contract.update', { scope: 'any' })
  renewContract(
    @Param('id', ParseUUIDPipe)
    id: string,

    @Body()
    dto: RenewContractDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.contractsService.renewContract(
      id,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  @Post('contracts/:id/actions/terminate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.contract.update', { scope: 'any' })
  terminateContract(
    @Param('id', ParseUUIDPipe)
    id: string,

    @Body()
    dto: TerminateContractDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.contractsService.terminateContract(
      id,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }
}
