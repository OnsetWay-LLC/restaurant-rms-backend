import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { AuthorizationContextService } from '../../auth/authorization/authorization-context.service';

import type {
  AuthorizationAssignment,
  AuthorizationContext,
  AuthorizationPermissionGrant,
  AuthorizationScopeType,
} from '../../auth/authorization/authorization.types';

import { AuthUsersRepository } from '../../auth/auth-users.repository';

import type { AssignUserRoleDto } from './dto/assign-user-role.dto';
import type { CreateRoleDto } from './dto/create-role.dto';
import type { ListSecurityUsersQueryDto } from './dto/list-security-users-query.dto';
import type { ListUserRolesQueryDto } from './dto/list-user-roles-query.dto';
import type { UpdateRoleParentDto } from './dto/update-role-parent.dto';
import type { UpdateRolePermissionsDto } from './dto/update-role-permissions.dto';

import { SecurityAccessRepository } from './security-access.repository';
import type {
  SecurityApplicationCode,
  SecurityUserListResult,
  SecurityUserProfile,
  SecurityUserRoleAssignment,
} from './security-access.types';
const APPLICATION_ACCESS_PERMISSIONS: Array<{
  code: SecurityApplicationCode;
  permission_code: string;
}> = [
  {
    code: 'restaurant',
    permission_code: 'app.restaurant.access',
  },
  {
    code: 'pos',
    permission_code: 'app.pos.access',
  },
  {
    code: 'kds',
    permission_code: 'app.kds.access',
  },
];
@Injectable()
export class SecurityAccessService {
  constructor(
    private readonly repository: SecurityAccessRepository,

    private readonly authUsersRepository: AuthUsersRepository,

    private readonly authorizationContextService: AuthorizationContextService,
  ) {}

  getPermissions() {
    return this.repository.getPermissions();
  }

  /*
   * ============================================
   * USERS (FR-SEC-001 — read endpoints)
   * ============================================
   */

  async getUsers(
    query: ListSecurityUsersQueryDto,
  ): Promise<SecurityUserListResult> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const offset = (page - 1) * limit;

    const filters = {
      search: query.search,
      status: query.status,
    };

    const [users, total] = await Promise.all([
      this.repository.findUsers({
        ...filters,
        limit,
        offset,
      }),

      this.repository.countUsers(filters),
    ]);

    const roleRows = await this.repository.findActiveRoleCodesByUserIds(
      users.map((user) => user.id),
    );

    const rolesByUserId = new Map<string, string[]>();

    for (const row of roleRows) {
      const roles = rolesByUserId.get(row.user_id) ?? [];

      roles.push(row.role_code);

      rolesByUserId.set(row.user_id, roles);
    }

    return {
      items: users.map((user) => ({
        ...user,
        roles: rolesByUserId.get(user.id) ?? [],
      })),
      total,
      page,
      limit,
    };
  }

  async getUserProfile(userId: string): Promise<SecurityUserProfile> {
    const user = await this.repository.findUserProfileById(userId);

    if (!user) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User was not found.',
      });
    }

    return user;
  }

  async getUserRoleAssignments(
    userId: string,
    query: ListUserRolesQueryDto,
  ): Promise<{
    user_id: string;
    items: SecurityUserRoleAssignment[];
  }> {
    const user = await this.repository.findUserProfileById(userId);

    if (!user) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User was not found.',
      });
    }

    const rows = await this.repository.findUserRoleAssignmentsDetailed(
      userId,
      query.include_revoked ?? false,
    );

    return {
      user_id: user.id,

      items: rows.map((row) => ({
        assignment_id: row.assignment_id,

        role: {
          id: row.role_id,
          code: row.role_code,
          name: row.role_name,
        },

        scope_type: row.scope_type,

        branch:
          row.branch_id !== null &&
          row.branch_code !== null &&
          row.branch_name !== null
            ? {
                id: row.branch_id,
                code: row.branch_code,
                name: row.branch_name,
              }
            : null,

        station_id: row.station_id,

        is_active: row.effective_to === null,

        effective_from: row.effective_from,
        effective_to: row.effective_to,

        created_by: row.created_by,
        created_at: row.created_at,
      })),
    };
  }

  async getRoles() {
    const roles = await this.repository.getRoles();

    return Promise.all(
      roles.map(async (role) => ({
        ...role,

        permissions: await this.repository.getRolePermissions(role.id),
      })),
    );
  }

  async getRole(roleId: string) {
    const role = await this.repository.findRoleById(roleId);

    if (!role) {
      throw new NotFoundException({
        code: 'ROLE_NOT_FOUND',
        message: 'Role was not found.',
      });
    }

    const permissions = await this.repository.getRolePermissions(role.id);

    return {
      ...role,
      permissions,
    };
  }

  async createRole(dto: CreateRoleDto) {
    const code = dto.code.trim().toUpperCase();

    const existing = await this.repository.findRoleByCode(code);

    if (existing) {
      throw new ConflictException({
        code: 'ROLE_CODE_ALREADY_EXISTS',
        message: 'A role with this code already exists.',
      });
    }

    const role = await this.repository.createRole({
      code,
      name: dto.name.trim(),
      description: dto.description?.trim() ?? null,
      requires_mfa: dto.requires_mfa ?? false,
    });

    return {
      ...role,
      permissions: [],
    };
  }

  async updateRolePermissions(
    roleId: string,
    dto: UpdateRolePermissionsDto,
    actorUserId: string,
  ) {
    const role = await this.repository.findRoleById(roleId);

    if (!role) {
      throw new NotFoundException({
        code: 'ROLE_NOT_FOUND',
        message: 'Role was not found.',
      });
    }

    /*
     * Current effective authority before the change.
     *
     * This includes inherited permissions.
     */
    const beforeEffectivePermissions = await this.getEffectiveRolePermissions(
      role.id,
    );

    /*
     * Normalize incoming codes before validation and persistence.
     */
    const normalizedPermissions = dto.permissions.map((permission) => ({
      code: permission.code.trim(),
      effect: permission.effect,
    }));

    const permissionCodes = normalizedPermissions.map(
      (permission) => permission.code,
    );

    const uniquePermissionCodes = new Set(permissionCodes);

    if (uniquePermissionCodes.size !== permissionCodes.length) {
      throw new BadRequestException({
        code: 'DUPLICATE_ROLE_PERMISSION',
        message: 'The same permission cannot be assigned more than once.',
      });
    }

    const existingPermissions =
      await this.repository.findPermissionsByCodes(permissionCodes);

    if (existingPermissions.length !== permissionCodes.length) {
      throw new BadRequestException({
        code: 'INVALID_PERMISSION',
        message: 'One or more permissions do not exist or are inactive.',
      });
    }

    /*
     * Calculate what this role WOULD effectively have after
     * replacing its direct permissions.
     *
     * Its parent remains unchanged.
     */
    const parentEffectivePermissions = role.parent_role_id
      ? await this.getEffectiveRolePermissions(role.parent_role_id)
      : [];

    const afterEffectivePermissions = this.resolvePermissionGrants([
      ...normalizedPermissions,
      ...parentEffectivePermissions,
    ]);

    /*
     * Only permissions that become newly ALLOWED are privilege gain.
     *
     * Removing permissions or adding DENY is not escalation.
     *
     * Important case:
     *
     * Parent = ALLOW X
     * Child  = DENY X
     *
     * Removing Child DENY exposes Parent ALLOW.
     *
     * That correctly appears here as newly allowed.
     */
    const newlyAllowedPermissions = this.getNewlyAllowedPermissionCodes(
      beforeEffectivePermissions,
      afterEffectivePermissions,
    );

    if (newlyAllowedPermissions.length > 0) {
      const actorAuthorization =
        await this.authorizationContextService.getContext(actorUserId);

      /*
       * Role definition is global to the restaurant.
       *
       * Therefore new authority requires the actor to own
       * these permissions at tenant scope.
       */
      this.assertActorHasPermissions(
        actorAuthorization,
        newlyAllowedPermissions,
        'tenant',
        null,
        null,
      );
    }

    const permissionIdByCode = new Map(
      existingPermissions.map((permission) => [permission.code, permission.id]),
    );

    const permissionsToSave = normalizedPermissions.map((permission) => ({
      permission_id: permissionIdByCode.get(permission.code)!,

      effect: permission.effect,
    }));

    await this.repository.replaceRolePermissions(role.id, permissionsToSave);

    return this.getRole(role.id);
  }

  async updateRoleParent(
    roleId: string,
    dto: UpdateRoleParentDto,
    actorUserId: string,
  ) {
    const role = await this.repository.findRoleById(roleId);

    if (!role) {
      throw new NotFoundException({
        code: 'ROLE_NOT_FOUND',
        message: 'Role was not found.',
      });
    }

    if (!role.is_active) {
      throw new ConflictException({
        code: 'ROLE_INACTIVE',
        message: 'Inactive role inheritance cannot be modified.',
      });
    }

    const beforeEffectivePermissions = await this.getEffectiveRolePermissions(
      role.id,
    );

    const directPermissions = await this.getDirectRolePermissionGrants(role.id);

    const parentRoleId = dto.parent_role_id;

    /*
     * ============================================
     * REMOVE INHERITANCE
     * ============================================
     *
     * Removing a parent can still increase authority.
     *
     * Example:
     *
     * Child  = ALLOW X
     * Parent = DENY X
     *
     * Removing Parent exposes ALLOW X.
     */
    if (parentRoleId === null) {
      const afterEffectivePermissions =
        this.resolvePermissionGrants(directPermissions);

      const newlyAllowedPermissions = this.getNewlyAllowedPermissionCodes(
        beforeEffectivePermissions,
        afterEffectivePermissions,
      );

      if (newlyAllowedPermissions.length > 0) {
        const actorAuthorization =
          await this.authorizationContextService.getContext(actorUserId);

        this.assertActorHasPermissions(
          actorAuthorization,
          newlyAllowedPermissions,
          'tenant',
          null,
          null,
        );
      }

      await this.repository.updateRoleParent(role.id, null, actorUserId);

      return this.getRole(role.id);
    }

    /*
     * Prevent direct self-cycle.
     */
    if (parentRoleId === role.id) {
      throw new ConflictException({
        code: 'ROLE_INHERITANCE_CYCLE',
        message: 'A role cannot inherit from itself.',
      });
    }

    const parentRole = await this.repository.findRoleById(parentRoleId);

    if (!parentRole) {
      throw new NotFoundException({
        code: 'PARENT_ROLE_NOT_FOUND',
        message: 'Parent role was not found.',
      });
    }

    if (!parentRole.is_active) {
      throw new ConflictException({
        code: 'PARENT_ROLE_INACTIVE',
        message: 'Inactive role cannot be used as a parent role.',
      });
    }

    const createsCycle = await this.repository.wouldCreateRoleInheritanceCycle(
      role.id,
      parentRole.id,
    );

    if (createsCycle) {
      throw new ConflictException({
        code: 'ROLE_INHERITANCE_CYCLE',
        message: 'Role inheritance would create a circular dependency.',
      });
    }

    /*
     * Calculate authority after attaching this parent.
     */
    const parentEffectivePermissions = await this.getEffectiveRolePermissions(
      parentRole.id,
    );

    const afterEffectivePermissions = this.resolvePermissionGrants([
      ...directPermissions,
      ...parentEffectivePermissions,
    ]);

    const newlyAllowedPermissions = this.getNewlyAllowedPermissionCodes(
      beforeEffectivePermissions,
      afterEffectivePermissions,
    );

    if (newlyAllowedPermissions.length > 0) {
      const actorAuthorization =
        await this.authorizationContextService.getContext(actorUserId);

      this.assertActorHasPermissions(
        actorAuthorization,
        newlyAllowedPermissions,
        'tenant',
        null,
        null,
      );
    }

    await this.repository.updateRoleParent(role.id, parentRole.id, actorUserId);

    return this.getRole(role.id);
  }

  async assignRoleToUser(
    userId: string,
    dto: AssignUserRoleDto,
    actorUserId: string,
  ) {
    const user = await this.authUsersRepository.findById(userId);

    if (!user) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User was not found.',
      });
    }

    const role = await this.repository.findRoleById(dto.role_id);

    if (!role) {
      throw new NotFoundException({
        code: 'ROLE_NOT_FOUND',
        message: 'Role was not found.',
      });
    }

    if (!role.is_active) {
      throw new ConflictException({
        code: 'ROLE_INACTIVE',
        message: 'Inactive role cannot be assigned.',
      });
    }

    const scopeIds = dto.scope_id ?? [];

    /*
     * Resolve the authority this role actually carries,
     * including inherited permissions and DENY precedence.
     */
    const roleEffectivePermissions = await this.getEffectiveRolePermissions(
      role.id,
    );

    const actorAuthorization =
      await this.authorizationContextService.getContext(actorUserId);

    const targetAuthorization =
      await this.authorizationContextService.getContext(userId);

    /*
     * ============================================
     * TENANT
     * ============================================
     */
    if (dto.scope_type === 'tenant') {
      if (scopeIds.length > 0) {
        throw new BadRequestException({
          code: 'TENANT_SCOPE_ID_NOT_ALLOWED',
          message: 'Tenant scope must not contain scope IDs.',
        });
      }

      this.assertAssignmentDoesNotEscalate(
        actorAuthorization,
        targetAuthorization,
        roleEffectivePermissions,
        'tenant',
        null,
        null,
      );

      await this.repository.createUserRoleAssignments([
        {
          user_id: userId,
          role_id: role.id,
          scope_type: 'tenant',
          branch_id: null,
          station_id: null,
          created_by: actorUserId,
        },
      ]);
    }

    /*
     * ============================================
     * BRANCH
     * ============================================
     */
    if (dto.scope_type === 'branch') {
      if (scopeIds.length === 0) {
        throw new UnprocessableEntityException({
          code: 'SEC_SCOPE_BRANCH_REQUIRED',
          message: 'At least one branch is required for branch scope.',
        });
      }

      const branches = await this.repository.findBranchesByIds(scopeIds);

      if (branches.length !== scopeIds.length) {
        throw new UnprocessableEntityException({
          code: 'SEC_SCOPE_BRANCH_INVALID',
          message: 'One or more branches are invalid.',
        });
      }

      /*
       * Check every requested branch independently.
       *
       * Actor may own permission X on branch A
       * but not branch B.
       */
      for (const branchId of scopeIds) {
        this.assertAssignmentDoesNotEscalate(
          actorAuthorization,
          targetAuthorization,
          roleEffectivePermissions,
          'branch',
          branchId,
          null,
        );
      }

      await this.repository.createUserRoleAssignments(
        scopeIds.map((branchId) => ({
          user_id: userId,
          role_id: role.id,
          scope_type: 'branch' as const,
          branch_id: branchId,
          station_id: null,
          created_by: actorUserId,
        })),
      );
    }

    /*
     * ============================================
     * STATION
     * ============================================
     */
    if (dto.scope_type === 'station') {
      throw new UnprocessableEntityException({
        code: 'SEC_SCOPE_STATION_INVALID',
        message:
          'Station scope is not available until the station registry is implemented.',
      });
    }

    const assignments = await this.repository.getActiveUserRoleAssignments(
      userId,
      role.id,
    );

    return {
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        full_name: user.full_name,
      },

      role: {
        id: role.id,
        code: role.code,
        name: role.name,
      },

      assignments,
    };
  }

  async revokeRoleFromUser(
    userId: string,
    assignmentId: string,
    actorUserId: string,
  ) {
    const assignment = await this.repository.findUserRoleAssignmentById(
      userId,
      assignmentId,
    );

    if (!assignment) {
      throw new NotFoundException({
        code: 'USER_ROLE_ASSIGNMENT_NOT_FOUND',
        message: 'User role assignment was not found.',
      });
    }

    if (assignment.effective_to) {
      return {
        ...assignment,
        already_revoked: true,
      };
    }

    /*
     * Revoking a role can also increase authority.
     *
     * Example:
     *
     * Role A = ALLOW X
     * Role B = DENY X
     *
     * Removing Role B makes X become ALLOW.
     */
    const actorAuthorization =
      await this.authorizationContextService.getContext(actorUserId);

    const targetAuthorization =
      await this.authorizationContextService.getContext(userId);

    const afterAssignments = targetAuthorization.assignments.filter(
      (item) => item.assignment_id !== assignmentId,
    );

    /*
     * Check tenant authority delta.
     */
    this.assertRevocationDoesNotEscalate(
      actorAuthorization,
      targetAuthorization.assignments,
      afterAssignments,
      'tenant',
      null,
      null,
    );

    /*
     * Check all branches potentially affected.
     */
    const branchIds = Array.from(
      new Set([
        ...targetAuthorization.allowed_branches,

        ...targetAuthorization.assignments
          .map((item) => item.branch_id)
          .filter((branchId): branchId is string => branchId !== null),
      ]),
    );

    for (const branchId of branchIds) {
      this.assertRevocationDoesNotEscalate(
        actorAuthorization,
        targetAuthorization.assignments,
        afterAssignments,
        'branch',
        branchId,
        null,
      );
    }

    /*
     * Check any existing station assignments defensively.
     */
    const stationTargets = Array.from(
      new Map(
        targetAuthorization.assignments
          .filter(
            (
              item,
            ): item is AuthorizationAssignment & {
              branch_id: string;
              station_id: string;
            } =>
              item.scope_type === 'station' &&
              item.branch_id !== null &&
              item.station_id !== null,
          )
          .map((item) => [
            `${item.branch_id}:${item.station_id}`,
            {
              branch_id: item.branch_id,
              station_id: item.station_id,
            },
          ]),
      ).values(),
    );

    for (const target of stationTargets) {
      this.assertRevocationDoesNotEscalate(
        actorAuthorization,
        targetAuthorization.assignments,
        afterAssignments,
        'station',
        target.branch_id,
        target.station_id,
      );
    }

    const revokedAssignment = await this.repository.revokeUserRoleAssignment(
      userId,
      assignmentId,
      actorUserId,
    );

    if (!revokedAssignment) {
      throw new ConflictException({
        code: 'USER_ROLE_REVOKE_CONFLICT',
        message: 'User role assignment could not be revoked.',
      });
    }

    return {
      ...revokedAssignment,
      already_revoked: false,
    };
  }

  async getEffectivePermissions(userId: string) {
    const user = await this.authUsersRepository.findById(userId);

    if (!user) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User was not found.',
      });
    }

    const authorization =
      await this.authorizationContextService.getContext(userId);

    const tenantAssignments = this.getApplicableAssignments(
      authorization.assignments,
      'tenant',
      null,
      null,
    );

    const tenantPermissions =
      this.resolveEffectivePermissions(tenantAssignments);

    const branchIds = Array.from(
      new Set([
        ...authorization.allowed_branches,

        ...authorization.assignments
          .map((assignment) => assignment.branch_id)
          .filter((branchId): branchId is string => branchId !== null),
      ]),
    ).sort();

    const branches = branchIds.map((branchId) => {
      const applicableAssignments = this.getApplicableAssignments(
        authorization.assignments,
        'branch',
        branchId,
        null,
      );

      return {
        branch_id: branchId,

        permissions: this.resolveEffectivePermissions(applicableAssignments),
      };
    });

    const stationTargets = Array.from(
      new Map(
        authorization.assignments
          .filter(
            (
              assignment,
            ): assignment is AuthorizationAssignment & {
              branch_id: string;
              station_id: string;
            } =>
              assignment.scope_type === 'station' &&
              assignment.branch_id !== null &&
              assignment.station_id !== null,
          )
          .map((assignment) => [
            `${assignment.branch_id}:${assignment.station_id}`,
            {
              branch_id: assignment.branch_id,
              station_id: assignment.station_id,
            },
          ]),
      ).values(),
    ).sort((a, b) => {
      const branchComparison = a.branch_id.localeCompare(b.branch_id);

      if (branchComparison !== 0) {
        return branchComparison;
      }

      return a.station_id.localeCompare(b.station_id);
    });

    const stations = stationTargets.map((target) => {
      const applicableAssignments = this.getApplicableAssignments(
        authorization.assignments,
        'station',
        target.branch_id,
        target.station_id,
      );

      return {
        branch_id: target.branch_id,

        station_id: target.station_id,

        permissions: this.resolveEffectivePermissions(applicableAssignments),
      };
    });

    return {
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        full_name: user.full_name,
      },

      roles: authorization.roles,

      requires_mfa: authorization.requires_mfa,

      has_tenant_scope: authorization.has_tenant_scope,

      allowed_branches: authorization.allowed_branches,

      perm_hash: authorization.perm_hash,

      scopes: {
        tenant: {
          permissions: tenantPermissions,
        },

        branches,

        stations,
      },
    };
  }
  async getAccessProfile(userId: string) {
    /*
     * Reuse the existing effective-permissions engine.
     *
     * We do NOT recalculate:
     *
     * - role inheritance
     * - DENY precedence
     * - tenant / branch scope
     *
     * getEffectivePermissions() already produces
     * the final resolved authority.
     */
    const effective = await this.getEffectivePermissions(userId);

    const applications = APPLICATION_ACCESS_PERMISSIONS.map((application) => {
      /*
       * Restaurant-wide application access.
       *
       * Only tenant assignments participate here.
       */
      const tenantPermission = effective.scopes.tenant.permissions.find(
        (permission) => permission.code === application.permission_code,
      );

      const tenantAccess = tenantPermission?.effect === 'allow';

      /*
       * Resolve the branches where this application is
       * effectively allowed.
       *
       * effective.scopes.branches already contains the
       * result after:
       *
       * tenant authority
       * +
       * branch authority
       * +
       * DENY precedence
       */
      const branchIds = effective.scopes.branches
        .filter((branch) =>
          branch.permissions.some(
            (permission) =>
              permission.code === application.permission_code &&
              permission.effect === 'allow',
          ),
        )
        .map((branch) => branch.branch_id)
        .sort();

      return {
        code: application.code,
        tenant_access: tenantAccess,
        branch_ids: branchIds,
      };
    }).filter(
      (application) =>
        application.tenant_access || application.branch_ids.length > 0,
    );

    return {
      user: effective.user,

      roles: effective.roles,

      requires_mfa: effective.requires_mfa,

      applications,

      allowed_branches: effective.allowed_branches,

      perm_hash: effective.perm_hash,

      scopes: effective.scopes,
    };
  }

  /*
   * ============================================
   * PRIVILEGE ESCALATION HELPERS
   * ============================================
   */

  private assertAssignmentDoesNotEscalate(
    actorAuthorization: AuthorizationContext,
    targetAuthorization: AuthorizationContext,
    rolePermissions: AuthorizationPermissionGrant[],
    scopeType: AuthorizationScopeType,
    branchId: string | null,
    stationId: string | null,
  ): void {
    const currentTargetAssignments = this.getApplicableAssignments(
      targetAuthorization.assignments,
      scopeType,
      branchId,
      stationId,
    );

    const beforePermissions = this.resolveEffectivePermissions(
      currentTargetAssignments,
    );

    /*
     * Simulate adding the role to this scope.
     */
    const afterPermissions = this.resolvePermissionGrants([
      ...beforePermissions,
      ...rolePermissions,
    ]);

    const newlyAllowedPermissions = this.getNewlyAllowedPermissionCodes(
      beforePermissions,
      afterPermissions,
    );

    this.assertActorHasPermissions(
      actorAuthorization,
      newlyAllowedPermissions,
      scopeType,
      branchId,
      stationId,
    );
  }

  private assertRevocationDoesNotEscalate(
    actorAuthorization: AuthorizationContext,
    beforeAssignments: AuthorizationAssignment[],
    afterAssignments: AuthorizationAssignment[],
    scopeType: AuthorizationScopeType,
    branchId: string | null,
    stationId: string | null,
  ): void {
    const beforeApplicable = this.getApplicableAssignments(
      beforeAssignments,
      scopeType,
      branchId,
      stationId,
    );

    const afterApplicable = this.getApplicableAssignments(
      afterAssignments,
      scopeType,
      branchId,
      stationId,
    );

    const beforePermissions =
      this.resolveEffectivePermissions(beforeApplicable);

    const afterPermissions = this.resolveEffectivePermissions(afterApplicable);

    const newlyAllowedPermissions = this.getNewlyAllowedPermissionCodes(
      beforePermissions,
      afterPermissions,
    );

    this.assertActorHasPermissions(
      actorAuthorization,
      newlyAllowedPermissions,
      scopeType,
      branchId,
      stationId,
    );
  }

  private assertActorHasPermissions(
    actorAuthorization: AuthorizationContext,
    requiredPermissionCodes: string[],
    scopeType: AuthorizationScopeType,
    branchId: string | null,
    stationId: string | null,
  ): void {
    if (requiredPermissionCodes.length === 0) {
      return;
    }

    const actorAssignments = this.getApplicableAssignments(
      actorAuthorization.assignments,
      scopeType,
      branchId,
      stationId,
    );

    const actorPermissions = this.resolveEffectivePermissions(actorAssignments);

    const actorAllowedPermissions = new Set(
      actorPermissions
        .filter((permission) => permission.effect === 'allow')
        .map((permission) => permission.code),
    );

    const missingPermissions = requiredPermissionCodes.filter(
      (permissionCode) => !actorAllowedPermissions.has(permissionCode),
    );

    if (missingPermissions.length > 0) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,

        code: 'SEC_PRIVILEGE_ESCALATION_DENIED',

        message:
          'Operation would grant permissions beyond the acting user authority.',

        missing_permissions: missingPermissions.sort(),
      });
    }
  }

  private getApplicableAssignments(
    assignments: AuthorizationAssignment[],
    scopeType: AuthorizationScopeType,
    branchId: string | null,
    stationId: string | null,
  ): AuthorizationAssignment[] {
    return assignments.filter((assignment) => {
      /*
       * Tenant assignment applies everywhere.
       */
      if (assignment.scope_type === 'tenant') {
        return true;
      }

      /*
       * Branch/station assignments do not provide
       * restaurant-wide authority.
       */
      if (scopeType === 'tenant') {
        return false;
      }

      /*
       * Branch assignment applies to the same branch.
       */
      if (assignment.scope_type === 'branch') {
        return assignment.branch_id === branchId;
      }

      /*
       * Station assignment only applies when checking
       * that exact station.
       */
      if (scopeType === 'station' && assignment.scope_type === 'station') {
        return (
          assignment.branch_id === branchId &&
          assignment.station_id === stationId
        );
      }

      return false;
    });
  }

  private async getEffectiveRolePermissions(
    roleId: string,
    visitedRoleIds = new Set<string>(),
  ): Promise<AuthorizationPermissionGrant[]> {
    /*
     * Defensive protection in case invalid circular data
     * somehow exists in DB.
     */
    if (visitedRoleIds.has(roleId)) {
      throw new ConflictException({
        code: 'ROLE_INHERITANCE_CYCLE',
        message: 'Circular role inheritance was detected.',
      });
    }

    visitedRoleIds.add(roleId);

    const role = await this.repository.findRoleById(roleId);

    if (!role || !role.is_active) {
      return [];
    }

    const directPermissions = await this.getDirectRolePermissionGrants(role.id);

    if (!role.parent_role_id) {
      return this.resolvePermissionGrants(directPermissions);
    }

    const parentPermissions = await this.getEffectiveRolePermissions(
      role.parent_role_id,
      visitedRoleIds,
    );

    return this.resolvePermissionGrants([
      ...directPermissions,
      ...parentPermissions,
    ]);
  }

  private async getDirectRolePermissionGrants(
    roleId: string,
  ): Promise<AuthorizationPermissionGrant[]> {
    const permissions = await this.repository.getRolePermissions(roleId);

    return permissions.map((permission) => ({
      code: permission.permission_code,
      effect: permission.effect,
    }));
  }

  private getNewlyAllowedPermissionCodes(
    before: AuthorizationPermissionGrant[],
    after: AuthorizationPermissionGrant[],
  ): string[] {
    const beforeAllowed = new Set(
      before
        .filter((permission) => permission.effect === 'allow')
        .map((permission) => permission.code),
    );

    return after
      .filter((permission) => permission.effect === 'allow')
      .map((permission) => permission.code)
      .filter((permissionCode) => !beforeAllowed.has(permissionCode))
      .sort();
  }

  private resolveEffectivePermissions(
    assignments: AuthorizationAssignment[],
  ): AuthorizationPermissionGrant[] {
    return this.resolvePermissionGrants(
      assignments.flatMap((assignment) => assignment.permissions),
    );
  }

  private resolvePermissionGrants(
    grants: AuthorizationPermissionGrant[],
  ): AuthorizationPermissionGrant[] {
    const permissionsByCode = new Map<
      string,
      AuthorizationPermissionGrant['effect'][]
    >();

    for (const permission of grants) {
      const effects = permissionsByCode.get(permission.code) ?? [];

      effects.push(permission.effect);

      permissionsByCode.set(permission.code, effects);
    }

    const result: AuthorizationPermissionGrant[] = [];

    for (const [code, effects] of permissionsByCode.entries()) {
      /*
       * Same authorization rule used by PermissionGuard:
       *
       * DENY wins.
       */
      if (effects.includes('deny')) {
        result.push({
          code,
          effect: 'deny',
        });

        continue;
      }

      if (effects.includes('allow')) {
        result.push({
          code,
          effect: 'allow',
        });
      }
    }

    return result.sort((a, b) => a.code.localeCompare(b.code));
  }
}
