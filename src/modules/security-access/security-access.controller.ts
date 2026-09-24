import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { AssignUserRoleDto } from './dto/assign-user-role.dto';
import { CreateRoleDto } from './dto/create-role.dto';
import { UpdateRoleParentDto } from './dto/update-role-parent.dto';
import { UpdateRolePermissionsDto } from './dto/update-role-permissions.dto';

import { SecurityAccessService } from './security-access.service';

@Controller('security')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SecurityAccessController {
  constructor(private readonly securityAccessService: SecurityAccessService) {}

  @Get('permissions')
  @RequirePermission('sec.permission.view', {
    scope: 'tenant',
  })
  getPermissions() {
    return this.securityAccessService.getPermissions();
  }

  @Get('roles')
  @RequirePermission('sec.permission.view', {
    scope: 'tenant',
  })
  getRoles() {
    return this.securityAccessService.getRoles();
  }

  @Get('roles/:id')
  @RequirePermission('sec.permission.view', {
    scope: 'tenant',
  })
  getRole(
    @Param('id', ParseUUIDPipe)
    id: string,
  ) {
    return this.securityAccessService.getRole(id);
  }

  @Post('roles')
  @RequirePermission('sec.role.create', {
    scope: 'tenant',
  })
  createRole(
    @Body()
    dto: CreateRoleDto,
  ) {
    return this.securityAccessService.createRole(dto);
  }

  @Put('roles/:id/permissions')
  @RequirePermission('sec.role.update', {
    scope: 'tenant',
  })
  updateRolePermissions(
    @Param('id', ParseUUIDPipe)
    id: string,

    @Body()
    dto: UpdateRolePermissionsDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.updateRolePermissions(
      id,
      dto,
      currentUser.claims.sub,
    );
  }

  @Put('roles/:id/parent')
  @RequirePermission('sec.role.update', {
    scope: 'tenant',
  })
  updateRoleParent(
    @Param('id', ParseUUIDPipe)
    roleId: string,

    @Body()
    dto: UpdateRoleParentDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.updateRoleParent(
      roleId,
      dto,
      currentUser.claims.sub,
    );
  }

  @Post('users/:id/roles')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('sec.user.update', {
    scope: 'tenant',
  })
  assignRoleToUser(
    @Param('id', ParseUUIDPipe)
    userId: string,

    @Body()
    dto: AssignUserRoleDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.assignRoleToUser(
      userId,
      dto,
      currentUser.claims.sub,
    );
  }

  @Post('users/:userId/roles/:assignmentId/revoke')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('sec.user.update', {
    scope: 'tenant',
  })
  revokeRoleFromUser(
    @Param('userId', ParseUUIDPipe)
    userId: string,

    @Param('assignmentId', ParseUUIDPipe)
    assignmentId: string,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.revokeRoleFromUser(
      userId,
      assignmentId,
      currentUser.claims.sub,
    );
  }
  @Get('me/access-profile')
  getMyAccessProfile(
    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.getAccessProfile(currentUser.claims.sub);
  }

  @Get('users/:id/effective-permissions')
  @RequirePermission('sec.permission.view', {
    scope: 'tenant',
  })
  getEffectivePermissions(
    @Param('id', ParseUUIDPipe)
    userId: string,
  ) {
    return this.securityAccessService.getEffectivePermissions(userId);
  }
}
