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
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { AssignUserRoleDto } from './dto/assign-user-role.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { CloneRoleDto } from './dto/clone-role.dto';
import { CreateRoleDto } from './dto/create-role.dto';
import { CreateSecurityUserDto } from './dto/create-security-user.dto';
import { ListRolesQueryDto } from './dto/list-roles-query.dto';
import { ListSecurityUsersQueryDto } from './dto/list-security-users-query.dto';
import { ListUserRolesQueryDto } from './dto/list-user-roles-query.dto';
import { UpdateRoleDto } from './dto/update-role.dto';
import { UpdateRoleParentDto } from './dto/update-role-parent.dto';
import { UpdateRolePermissionsDto } from './dto/update-role-permissions.dto';
import { UpdateSecurityUserDto } from './dto/update-security-user.dto';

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
  getRoles(@Query() query: ListRolesQueryDto) {
    return this.securityAccessService.getRoles(query.status ?? 'active');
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

  /*
   * Pending_Changes F — owner-made roles only (403 SYSTEM_ROLE_READONLY).
   */
  @Patch('roles/:id')
  @RequirePermission('sec.role.update', {
    scope: 'tenant',
  })
  updateRole(
    @Param('id', ParseUUIDPipe)
    id: string,

    @Body()
    dto: UpdateRoleDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.updateRole(
      id,
      dto,
      currentUser.claims.sub,
    );
  }

  /*
   * Pending_Changes F2 — "similar role": copy any role into a new
   * editable one.
   */
  @Post('roles/:id/clone')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('sec.role.create', {
    scope: 'tenant',
  })
  cloneRole(
    @Param('id', ParseUUIDPipe)
    id: string,

    @Body()
    dto: CloneRoleDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.cloneRole(
      id,
      dto,
      currentUser.claims.sub,
    );
  }

  /*
   * Pending_Changes A / F3 — { deleted: true } or { archived: true }.
   */
  @Delete('roles/:id')
  @RequirePermission('sec.role.update', {
    scope: 'tenant',
  })
  deleteRole(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.deleteRole(id, currentUser.claims.sub);
  }

  @Post('roles/:id/restore')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('sec.role.update', {
    scope: 'tenant',
  })
  restoreRole(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.restoreRole(id, currentUser.claims.sub);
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

  /*
   * FR-SEC-001 — Users list (read-only).
   */
  @Get('users')
  @RequirePermission('sec.user.view', {
    scope: 'tenant',
  })
  getUsers(
    @Query()
    query: ListSecurityUsersQueryDto,
  ) {
    return this.securityAccessService.getUsers(query);
  }

  /*
   * FR-SEC-001 — Create user.
   */
  @Post('users')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('sec.user.create', {
    scope: 'tenant',
  })
  createUser(
    @Body()
    dto: CreateSecurityUserDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.createUser(dto, currentUser.claims.sub);
  }

  /*
   * FR-SEC-001 — Update / deactivate user (requires Idempotency-Key).
   */
  @Patch('users/:id')
  @RequirePermission('sec.user.update', {
    scope: 'tenant',
  })
  updateUser(
    @Param('id', ParseUUIDPipe)
    userId: string,

    @Body()
    dto: UpdateSecurityUserDto,

    @Headers('idempotency-key')
    idempotencyKey: string | undefined,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.updateUser(
      userId,
      dto,
      idempotencyKey,
      currentUser.claims.sub,
    );
  }

  /*
   * Pending_Changes A — { deleted: true } or { archived: true }.
   */
  @Delete('users/:id')
  @RequirePermission('sec.user.update', {
    scope: 'tenant',
  })
  deleteUser(
    @Param('id', ParseUUIDPipe)
    userId: string,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.deleteUser(
      userId,
      currentUser.claims.sub,
    );
  }

  @Post('users/:id/restore')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('sec.user.update', {
    scope: 'tenant',
  })
  restoreUser(
    @Param('id', ParseUUIDPipe)
    userId: string,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.restoreUser(
      userId,
      currentUser.claims.sub,
    );
  }

  /*
   * Frontend issue 4.6 — unlock an account locked by failed logins.
   */
  @Post('users/:id/unlock')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('sec.user.update', {
    scope: 'tenant',
  })
  unlockUser(
    @Param('id', ParseUUIDPipe)
    userId: string,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.unlockUser(
      userId,
      currentUser.claims.sub,
    );
  }

  /*
   * Resend the email verification link.
   */
  @Post('users/:id/send-verification-email')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('sec.user.update', {
    scope: 'tenant',
  })
  sendVerificationEmail(
    @Param('id', ParseUUIDPipe)
    userId: string,
  ) {
    return this.securityAccessService.sendVerificationEmail(userId);
  }

  /*
   * FR-SEC-007 — Change own password.
   * No permission code: any authenticated user may change their own
   * password; the service rejects changing another user's password.
   */
  @Post('users/:id/change-password')
  @HttpCode(HttpStatus.OK)
  changePassword(
    @Param('id', ParseUUIDPipe)
    userId: string,

    @Body()
    dto: ChangePasswordDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.securityAccessService.changePassword(
      userId,
      dto,
      currentUser.claims.sub,
    );
  }

  /*
   * FR-SEC-001 — User profile (read-only).
   * Secrets (password/PIN hashes, MFA secret) are never returned.
   */
  @Get('users/:id')
  @RequirePermission('sec.user.view', {
    scope: 'tenant',
  })
  getUser(
    @Param('id', ParseUUIDPipe)
    userId: string,
  ) {
    return this.securityAccessService.getUserProfile(userId);
  }

  /*
   * FR-SEC-023 — User role/scope assignments.
   * Provides assignment_id values used by the revoke endpoint.
   */
  @Get('users/:id/roles')
  @RequirePermission('sec.scope.view', {
    scope: 'tenant',
  })
  getUserRoles(
    @Param('id', ParseUUIDPipe)
    userId: string,

    @Query()
    query: ListUserRolesQueryDto,
  ) {
    return this.securityAccessService.getUserRoleAssignments(userId, query);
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
