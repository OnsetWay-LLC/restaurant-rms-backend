import {
  Body,
  Controller,
  Delete,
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

import { BranchesService } from './branches.service';

import { CreateBranchDto } from './dto/create-branch.dto';

import { UpdateBranchDto } from './dto/update-branch.dto';

import type { AccessibleBranch, Branch } from './branches.types';

import type { DeleteOutcome } from '../../../common/database/hard-delete';

@Controller('organization/branches')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class BranchesController {
  constructor(private readonly branchesService: BranchesService) {}

  @Post()
  @RequirePermission('org.branch.create', {
    scope: 'tenant',
  })
  createBranch(
    @Body()
    createBranchDto: CreateBranchDto,
  ): Promise<Branch> {
    return this.branchesService.createBranch(createBranchDto);
  }

  /*
   * Administration endpoint.
   *
   * Returns all branches and therefore requires
   * tenant-wide org.branch.view authority.
   */
  @Get()
  @RequirePermission('org.branch.view', {
    scope: 'tenant',
  })
  getAllBranches(
    @Query('contract_type') contractType?: string,
    @Query('status') status?: string,
  ): Promise<Branch[]> {
    return this.branchesService.getAllBranches(contractType, status);
  }

  /*
   * Runtime endpoint for Branch Selector.
   *
   * IMPORTANT:
   * Keep this route BEFORE @Get(':id').
   *
   * Otherwise "accessible" could be interpreted
   * as the dynamic :id route.
   *
   * No @RequirePermission is needed because:
   *
   * - JwtAuthGuard authenticates the user.
   * - allowed_branches was already resolved by
   *   the backend authorization engine.
   * - this endpoint only exposes the current
   *   user's own accessible branches.
   */
  @Get('accessible')
  getAccessibleBranches(
    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ): Promise<AccessibleBranch[]> {
    return this.branchesService.getAccessibleBranches(
      currentUser.authorization.allowed_branches,
    );
  }

  @Get(':id')
  @RequirePermission('org.branch.view', {
    scope: 'branch',

    branchKey: 'id',

    branchSource: 'params',
  })
  getBranchById(
    @Param('id', new ParseUUIDPipe())
    id: string,
  ): Promise<Branch> {
    return this.branchesService.getBranchById(id);
  }

  @Patch(':id')
  @RequirePermission('org.branch.update', {
    scope: 'branch',

    branchKey: 'id',

    branchSource: 'params',
  })
  updateBranch(
    @Param('id', new ParseUUIDPipe())
    id: string,

    @Body()
    updateBranchDto: UpdateBranchDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ): Promise<Branch> {
    return this.branchesService.updateBranch(
      id,
      updateBranchDto,
      currentUser.claims.sub,
    );
  }

  @Post(':id/restore')
  @RequirePermission('org.branch.update', {
    scope: 'tenant',
  })
  restoreBranch(
    @Param('id', new ParseUUIDPipe())
    id: string,
  ): Promise<Branch> {
    return this.branchesService.restoreBranch(id);
  }

  /*
   * Pending_Changes A — { deleted: true } or { archived: true }.
   */
  @Delete(':id')
  @RequirePermission('org.branch.update', {
    scope: 'tenant',
  })
  deleteBranch(
    @Param('id', new ParseUUIDPipe())
    id: string,
  ): Promise<DeleteOutcome> {
    return this.branchesService.deleteBranch(id);
  }
}
