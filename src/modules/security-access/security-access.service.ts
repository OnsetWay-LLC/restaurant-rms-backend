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

import { AuthSessionsRepository } from '../../auth/auth-sessions.repository';
import { AuthUsersRepository } from '../../auth/auth-users.repository';
import { EmailVerificationService } from '../../auth/services/email-verification.service';
import { PasswordService } from '../../auth/services/password.service';
import { SecurityNotifierService } from '../../auth/services/security-notifier.service';

import type { DeleteOutcome } from '../../common/database/hard-delete';
import { normalizePhone } from '../../common/validation/phone';

import { NotificationsService } from '../notifications/notifications.service';

import { isFinanceManagerAlias } from './cfo-role.maintenance';

import type { AssignUserRoleDto } from './dto/assign-user-role.dto';
import type { ChangePasswordDto } from './dto/change-password.dto';
import type { CloneRoleDto } from './dto/clone-role.dto';
import type { CreateRoleDto } from './dto/create-role.dto';
import type { CreateSecurityUserDto } from './dto/create-security-user.dto';
import type { ListSecurityUsersQueryDto } from './dto/list-security-users-query.dto';
import type { ListUserRolesQueryDto } from './dto/list-user-roles-query.dto';
import type { UpdateRoleParentDto } from './dto/update-role-parent.dto';
import type { UpdateRoleDto } from './dto/update-role.dto';
import type { UpdateRolePermissionsDto } from './dto/update-role-permissions.dto';
import type { UpdateSecurityUserDto } from './dto/update-security-user.dto';

import { SecurityAccessRepository } from './security-access.repository';
import type {
  CreatedSecurityUser,
  SecurityApplicationCode,
  UpdateSecurityUserRecord,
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
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hasPostgresCode(error: unknown, code: string): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }

  return (error as { code?: unknown }).code === code;
}

function getConstraint(error: unknown): string {
  if (typeof error !== 'object' || error === null) {
    return '';
  }

  const constraint = (error as { constraint?: unknown }).constraint;

  return typeof constraint === 'string' ? constraint : '';
}

@Injectable()
export class SecurityAccessService {
  constructor(
    private readonly repository: SecurityAccessRepository,

    private readonly authUsersRepository: AuthUsersRepository,

    private readonly authorizationContextService: AuthorizationContextService,

    private readonly authSessionsRepository: AuthSessionsRepository,

    private readonly passwordService: PasswordService,

    private readonly emailVerificationService: EmailVerificationService,

    private readonly securityNotifier: SecurityNotifierService,

    private readonly notifications: NotificationsService,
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

  /*
   * FR-SEC-001 — create user.
   * The initial password is set by the creator and the user must
   * change it on first login (must_change_password = true).
   */
  async createUser(
    dto: CreateSecurityUserDto,
    actorUserId: string,
  ): Promise<CreatedSecurityUser> {
    const username = dto.username.trim();
    const email = dto.email.trim().toLowerCase();
    const phone = normalizePhone(dto.phone) ?? null;

    if (await this.repository.userExistsByField('username', username)) {
      throw this.usernameExists();
    }

    if (await this.repository.userExistsByField('email', email)) {
      throw this.emailExists();
    }

    if (phone && (await this.repository.userExistsByField('phone', phone))) {
      throw this.phoneExists();
    }

    if (dto.default_branch_id) {
      await this.assertBranchExists(dto.default_branch_id);
    }

    const passwordHash = await this.passwordService.hash(dto.password);

    let created: SecurityUserProfile;

    try {
      created = await this.repository.createUser({
        username,
        full_name: dto.full_name.trim(),
        email,
        phone,
        default_branch_id: dto.default_branch_id ?? null,
        password_hash: passwordHash,
        password_changed_at: new Date(),
        must_change_password: true,
        status: 'active',
        created_by: actorUserId,
      });
    } catch (error) {
      throw this.mapUserUniqueViolation(error);
    }

    /*
     * Mandatory email verification: the user cannot log in until the
     * link is used. A delivery failure does not undo the creation;
     * the OWNER can resend.
     */
    let verificationEmailSent = true;

    try {
      await this.emailVerificationService.sendVerification(created.id);
    } catch {
      verificationEmailSent = false;
    }

    await this.notifications.notifySafe({
      type: 'security.user_created',
      params: {
        username: created.username,
        full_name: created.full_name,
        email: created.email,
      },
      entity: { kind: 'user', id: created.id, label: created.full_name },
      actorUserId,
      recipients: {
        permissions: [{ code: 'sec.user.create', branchId: null }],
      },
    });

    return {
      ...created,
      verification_email_sent: verificationEmailSent,
    };
  }

  /*
   * Resend the verification link (OWNER).
   */
  sendVerificationEmail(
    userId: string,
  ): Promise<{ message: string; sent_to: string }> {
    return this.emailVerificationService.sendVerification(userId);
  }

  /*
   * FR-SEC-001 — update / deactivate user.
   * No hard delete: deactivation is status suspended / terminated.
   * Deactivation revokes every active session of the user.
   */
  async updateUser(
    userId: string,
    dto: UpdateSecurityUserDto,
    idempotencyKey: string | undefined,
    actorUserId: string,
  ): Promise<SecurityUserProfile> {
    if (!idempotencyKey || !UUID_PATTERN.test(idempotencyKey)) {
      throw new BadRequestException([
        'Idempotency-Key header is required and must be a UUID.',
      ]);
    }

    if (
      dto.status === undefined &&
      dto.full_name === undefined &&
      dto.default_branch_id === undefined
    ) {
      throw new BadRequestException([
        'At least one of status, full_name or default_branch_id is required.',
      ]);
    }

    const current = await this.repository.findUserProfileById(userId);

    if (!current) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User was not found.',
      });
    }

    /*
     * A user cannot change their own account status
     * (prevents an administrator from locking themselves out).
     */
    if (
      dto.status !== undefined &&
      dto.status !== current.status &&
      userId === actorUserId
    ) {
      throw new ForbiddenException({
        code: 'SEC_SELF_STATUS_CHANGE_DENIED',
        message: 'You cannot change the status of your own account.',
      });
    }

    if (current.archived_at) {
      throw new ConflictException({
        code: 'USER_ARCHIVED',
        message: 'This user is archived.',
      });
    }

    if (
      dto.status !== undefined &&
      dto.status !== 'active' &&
      current.status === 'active'
    ) {
      await this.assertNotLastOwner(userId);
    }

    if (dto.default_branch_id) {
      await this.assertBranchExists(dto.default_branch_id);
    }

    const now = new Date();

    const record: UpdateSecurityUserRecord = {
      updated_by: actorUserId,
      updated_at: now,
    };

    if (dto.full_name !== undefined) {
      record.full_name = dto.full_name.trim();
    }

    if (dto.default_branch_id !== undefined) {
      record.default_branch_id = dto.default_branch_id;
    }

    const statusChanged =
      dto.status !== undefined && dto.status !== current.status;

    const deactivating =
      statusChanged &&
      (dto.status === 'suspended' || dto.status === 'terminated');

    if (statusChanged) {
      record.status = dto.status;

      if (dto.status === 'active') {
        record.deactivated_at = null;
        record.deactivated_reason = null;
      } else {
        record.deactivated_at = now;
      }
    }

    return this.repository.transaction(async (trx) => {
      if (statusChanged && dto.status === 'active') {
        await this.repository.assertUserSeatAvailable(trx);
      }

      const updated = await this.repository.updateUser(userId, record, trx);

      if (!updated) {
        throw new NotFoundException({
          code: 'USER_NOT_FOUND',
          message: 'User was not found.',
        });
      }

      if (deactivating) {
        await this.authSessionsRepository.revokeAllByUser(
          userId,
          actorUserId,
          trx,
        );
      }

      return updated;
    });
  }

  /*
   * FR-SEC-007 — a user changes their own password.
   * Optional: must_change_password is informational only and is
   * cleared here. No other endpoint is blocked by it.
   */
  async changePassword(
    userId: string,
    dto: ChangePasswordDto,
    actorUserId: string,
  ): Promise<{ message: string; must_change_password: boolean }> {
    if (userId !== actorUserId) {
      throw new ForbiddenException({
        code: 'SEC_CHANGE_PASSWORD_SELF_ONLY',
        message: 'You can only change your own password.',
      });
    }

    const user = await this.authUsersRepository.findById(userId);

    if (!user) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User was not found.',
      });
    }

    const currentValid =
      !!user.password_hash &&
      (await this.passwordService.verify(
        user.password_hash,
        dto.current_password,
      ));

    if (!currentValid) {
      throw new UnprocessableEntityException({
        code: 'SEC_CURRENT_PASSWORD_INVALID',
        message: 'Current password is incorrect.',
      });
    }

    if (dto.new_password === dto.current_password) {
      throw new UnprocessableEntityException({
        code: 'SEC_PASSWORD_REUSE_DENIED',
        message: 'New password must be different from the current password.',
      });
    }

    const passwordHash = await this.passwordService.hash(dto.new_password);

    await this.repository.updateUserPassword(userId, passwordHash);

    try {
      await this.securityNotifier.passwordChanged(
        this.notifications.knex,
        userId,
        'change',
      );
    } catch {
      /* a notification problem never fails the password change */
    }

    return {
      message: 'Password changed successfully.',
      must_change_password: false,
    };
  }

  /*
   * NTF — security.role_changed to whoever manages roles.
   */
  private notifyRoleChanged(
    role: { id: string; code: string; name: string },
    change: 'permissions' | 'parent' | 'details' | 'deleted',
    actorUserId: string,
  ): Promise<unknown> {
    return this.notifications.notifySafe({
      type: 'security.role_changed',
      params: { role_name: role.name, role_code: role.code, change },
      entity: { kind: 'role', id: role.id, label: role.name },
      actorUserId,
      recipients: {
        permissions: [{ code: 'sec.role.update', branchId: null }],
      },
    });
  }

  private async assertBranchExists(branchId: string): Promise<void> {
    if (!(await this.repository.branchExists(branchId))) {
      throw new UnprocessableEntityException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Default branch was not found.',
      });
    }
  }

  private mapUserUniqueViolation(error: unknown): unknown {
    if (!hasPostgresCode(error, '23505')) {
      return error;
    }

    const constraint = getConstraint(error);

    if (constraint.includes('username')) {
      return this.usernameExists();
    }

    if (constraint.includes('email')) {
      return this.emailExists();
    }

    if (constraint.includes('phone')) {
      return this.phoneExists();
    }

    return error;
  }

  private usernameExists(): ConflictException {
    return new ConflictException({
      code: 'SEC_USERNAME_EXISTS',
      message: 'This username is already registered.',
    });
  }

  private emailExists(): ConflictException {
    return new ConflictException({
      code: 'SEC_USER_EMAIL_EXISTS',
      message: 'This email is already registered.',
    });
  }

  private phoneExists(): ConflictException {
    return new ConflictException({
      code: 'SEC_USER_PHONE_EXISTS',
      message: 'This phone number is already registered.',
    });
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

  async getRoles(status: 'active' | 'archived' | 'all' = 'active') {
    const roles = await this.repository.getRoles(status);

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

    this.assertNotSecondFinanceManager(code, dto.name);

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

  /*
   * ============================================
   * Pending_Changes F — owner-made roles
   * ============================================
   */

  /*
   * PATCH /security/roles/:id — name, description, requires_mfa.
   */
  async updateRole(roleId: string, dto: UpdateRoleDto, actorUserId: string) {
    const role = await this.getEditableRole(roleId);

    const changes: {
      name?: string;
      description?: string | null;
      requires_mfa?: boolean;
    } = {};

    if (dto.name !== undefined && dto.name.trim() !== role.name) {
      const name = dto.name.trim();

      this.assertNotSecondFinanceManager(role.code, name);

      const sameName = await this.repository.findRoleByName(name);

      if (sameName && sameName.id !== role.id) {
        throw this.roleNameExists();
      }

      changes.name = name;
    }

    if (dto.description !== undefined) {
      changes.description = dto.description?.trim() || null;
    }

    if (dto.requires_mfa !== undefined) {
      changes.requires_mfa = dto.requires_mfa;
    }

    if (Object.keys(changes).length === 0) {
      throw new BadRequestException({
        code: 'NOTHING_TO_UPDATE',
        message: 'No changes were provided.',
      });
    }

    await this.repository.updateRoleDetails(role.id, changes, actorUserId);

    await this.notifyRoleChanged(role, 'details', actorUserId);

    return this.getRole(role.id);
  }

  /*
   * POST /security/roles/:id/clone — "similar role" (F2). Any role can be
   * the source (system or owner-made). The actor must already hold every
   * permission the new role allows.
   */
  async cloneRole(
    sourceRoleId: string,
    dto: CloneRoleDto,
    actorUserId: string,
  ) {
    const source = await this.repository.findRoleById(sourceRoleId);

    if (!source || !source.is_active) {
      throw new NotFoundException({
        code: 'ROLE_NOT_FOUND',
        message: 'Role was not found.',
      });
    }

    const code = dto.code.trim().toUpperCase();
    const name = dto.name.trim();

    this.assertNotSecondFinanceManager(code, name);

    if (await this.repository.findRoleByCode(code)) {
      throw new ConflictException({
        code: 'ROLE_CODE_ALREADY_EXISTS',
        message: 'A role with this code already exists.',
      });
    }

    if (await this.repository.findRoleByName(name)) {
      throw this.roleNameExists();
    }

    const effective = await this.getEffectiveRolePermissions(source.id);

    const allowed = effective
      .filter((permission) => permission.effect === 'allow')
      .map((permission) => permission.code);

    if (allowed.length > 0) {
      const actorAuthorization =
        await this.authorizationContextService.getContext(actorUserId);

      this.assertActorHasPermissions(
        actorAuthorization,
        allowed,
        'tenant',
        null,
        null,
      );
    }

    let roleId: string;

    try {
      roleId = await this.repository.cloneRole(
        source.id,
        {
          code,
          name,
          description: dto.description?.trim() ?? source.description ?? null,
          requires_mfa: dto.requires_mfa ?? source.requires_mfa,
          parent_role_id: source.parent_role_id,
        },
        actorUserId,
      );
    } catch (error) {
      if (hasPostgresCode(error, '23505')) {
        throw getConstraint(error).includes('name')
          ? this.roleNameExists()
          : new ConflictException({
              code: 'ROLE_CODE_ALREADY_EXISTS',
              message: 'A role with this code already exists.',
            });
      }

      throw error;
    }

    return this.getRole(roleId);
  }

  /*
   * DELETE /security/roles/:id (F3 / A3). System roles cannot be
   * deleted. Refused while users hold it or other roles inherit it.
   * Never assigned → deleted; assigned before → archived.
   */
  async deleteRole(
    roleId: string,
    actorUserId: string,
  ): Promise<DeleteOutcome> {
    const role = await this.getEditableRole(roleId, true);

    if (!role.is_active) {
      return { archived: true };
    }

    const usage = await this.repository.countRoleUsage(role.id);

    if (usage.active_assignments > 0 || usage.child_roles > 0) {
      throw new ConflictException({
        code: 'ROLE_IN_USE',
        message:
          'Users still hold this role or other roles inherit it. Revoke or move them first.',
        active_assignments: usage.active_assignments,
        child_roles: usage.child_roles,
      });
    }

    const deleted = await this.repository.deleteOrArchiveRole(
      role.id,
      usage.all_assignments > 0,
      actorUserId,
    );

    await this.notifyRoleChanged(role, 'deleted', actorUserId);

    return deleted ? { deleted: true } : { archived: true };
  }

  /*
   * POST /security/roles/:id/restore (A11). Archived → active again.
   */
  async restoreRole(roleId: string, actorUserId: string) {
    const role = await this.getEditableRole(roleId, true);

    if (role.is_active) {
      throw new ConflictException({
        code: 'NOT_ARCHIVED',
        message: 'This role is not archived.',
      });
    }

    const clash =
      (await this.repository.findActiveRoleByName(role.name, role.id)) ??
      undefined;

    if (clash) {
      throw new ConflictException({
        code: 'CODE_TAKEN',
        message: 'An active role with the same name already exists.',
      });
    }

    if (role.parent_role_id) {
      const parent = await this.repository.findRoleById(role.parent_role_id);

      if (!parent || !parent.is_active) {
        throw new ConflictException({
          code: 'PARENT_ROLE_ARCHIVED',
          message:
            'The parent role of this role is archived. Restore it first.',
        });
      }
    }

    await this.repository.restoreRole(role.id, actorUserId);

    return this.getRole(role.id);
  }

  private async getEditableRole(roleId: string, allowInactive = false) {
    const role = await this.repository.findRoleById(roleId);

    if (!role || (!allowInactive && !role.is_active)) {
      throw new NotFoundException({
        code: 'ROLE_NOT_FOUND',
        message: 'Role was not found.',
      });
    }

    this.assertNotSystemRole(role);

    return role;
  }

  /*
   * F1 — system roles are fixed by the seed.
   */
  /*
   * X2 - there is exactly ONE finance-manager role (CFO): no custom or
   * cloned role may carry the code or the name of a second one.
   */
  private assertNotSecondFinanceManager(code: string, name: string): void {
    if (isFinanceManagerAlias(code, name)) {
      throw new ConflictException({
        code: 'CFO_ROLE_IS_UNIQUE',
        message:
          'There is exactly one finance manager role: CFO. Use it instead of creating another.',
      });
    }
  }

  /*
   * X2 (revised 2026-11-15) - a CFO may hold other roles (owner, mother or
   * branch accountant ...), but only ONE user is the CFO at a time.
   * Re-assigning CFO to the current CFO changes nothing.
   */
  private async assertCfoSingleRole(
    userId: string,
    roleCode: string,
  ): Promise<void> {
    if (roleCode !== 'CFO') {
      return;
    }

    const holder = await this.repository.findOtherActiveCfoHolder(userId);

    if (holder) {
      throw new ConflictException({
        code: 'CFO_ALREADY_ASSIGNED',
        message:
          'There is already a CFO. Revoke the CFO role from the current holder first.',
        current_cfo_user_id: holder,
      });
    }
  }

  /*
   * X2 - a CFO (who is not the owner) manages accountants only: the CFO
   * holds sec.user.* so that accountants can be created and assigned, but
   * can neither hand out nor take away any other role.
   */
  private async assertCfoActorMayHandle(
    roleCode: string,
    actorUserId: string,
  ): Promise<void> {
    if (roleCode === 'ACCOUNTANT' || roleCode === 'HQ_ACCOUNTANT') {
      return;
    }

    if (await this.repository.userHasActiveRole(actorUserId, 'OWNER')) {
      return;
    }

    if (await this.repository.userHasActiveRole(actorUserId, 'CFO')) {
      throw new ForbiddenException({
        code: 'CFO_ASSIGNS_ACCOUNTANTS_ONLY',
        message:
          'The CFO assigns and revokes the accountant roles only (ACCOUNTANT per branch, HQ_ACCOUNTANT).',
      });
    }
  }

  /*
   * ACC-ENT (ERP design 2026-10-22):
   * - the owner appoints the CFO (restaurant-wide);
   * - the CFO alone creates, moves and removes accountants
   *   (acc.accountants.manage): the mother's accountant is
   *   restaurant-wide, a branch accountant is tied to one branch.
   */
  private async assertAccountingRoleAuthority(
    roleCode: string,
    actorUserId: string,
    assignment?: { scope_type: string; scope_ids: string[] },
  ): Promise<void> {
    if (roleCode === 'CFO') {
      if (!(await this.repository.userHasActiveRole(actorUserId, 'OWNER'))) {
        throw new ForbiddenException({
          code: 'CFO_ASSIGNED_BY_OWNER',
          message: 'Only the owner appoints the CFO.',
        });
      }
    } else if (roleCode === 'HQ_ACCOUNTANT' || roleCode === 'ACCOUNTANT') {
      const context =
        await this.authorizationContextService.getContext(actorUserId);
      const grants = context.assignments
        .filter((item) => item.scope_type === 'tenant')
        .flatMap((item) => item.permissions)
        .filter((grant) => grant.code === 'acc.accountants.manage');

      if (
        grants.length === 0 ||
        grants.some((grant) => grant.effect === 'deny')
      ) {
        throw new ForbiddenException({
          code: 'ACCOUNTANTS_MANAGED_BY_CFO',
          message: 'Only the CFO creates, moves or removes accountants.',
        });
      }
    } else {
      return;
    }

    if (!assignment) return;

    const branchRole = roleCode === 'ACCOUNTANT';
    const valid = branchRole
      ? assignment.scope_type === 'branch' && assignment.scope_ids.length === 1
      : assignment.scope_type === 'tenant';

    if (!valid) {
      throw new UnprocessableEntityException({
        code: 'ACCOUNTING_ROLE_SCOPE_INVALID',
        message: branchRole
          ? 'A branch accountant is assigned to exactly one branch.'
          : 'This role is assigned restaurant-wide.',
      });
    }
  }

  private assertNotSystemRole(role: { is_system_role: boolean }): void {
    if (role.is_system_role) {
      throw new ForbiddenException({
        code: 'SYSTEM_ROLE_READONLY',
        message:
          'System roles cannot be changed or deleted. Use "similar role" to make an editable copy.',
      });
    }
  }

  private roleNameExists(): ConflictException {
    return new ConflictException({
      code: 'ROLE_NAME_ALREADY_EXISTS',
      message: 'A role with this name already exists.',
    });
  }

  /*
   * ============================================
   * Pending_Changes A — users
   * ============================================
   */

  /*
   * DELETE /security/users/:id. Not yourself, not the last owner.
   * Never signed in → deleted; otherwise archived (terminated, roles
   * ended, sessions revoked, hidden from the list).
   */
  async deleteUser(
    userId: string,
    actorUserId: string,
  ): Promise<DeleteOutcome> {
    if (userId === actorUserId) {
      throw new ForbiddenException({
        code: 'SEC_SELF_DELETE_DENIED',
        message: 'You cannot delete your own account.',
      });
    }

    const user = await this.repository.findUserArchiveInfo(userId);

    if (!user) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User was not found.',
      });
    }

    if (user.archived_at) {
      return { archived: true };
    }

    await this.assertNotLastOwner(userId);

    return this.repository.transaction(async (trx) => {
      if (
        user.last_login_at === null &&
        (await this.repository.tryDeleteUser(trx, userId))
      ) {
        return { deleted: true as const };
      }

      await this.repository.archiveUser(trx, userId, actorUserId);

      await this.authSessionsRepository.revokeAllByUser(
        userId,
        actorUserId,
        trx,
      );

      return { archived: true as const };
    });
  }

  /*
   * POST /security/users/:id/restore (A11). Archived → active again.
   * The roles that were ended at archive time are NOT given back.
   */
  async restoreUser(
    userId: string,
    actorUserId: string,
  ): Promise<SecurityUserProfile> {
    const user = await this.repository.findUserRestoreInfo(userId);

    if (!user) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User was not found.',
      });
    }

    if (!user.archived_at) {
      throw new ConflictException({
        code: 'NOT_ARCHIVED',
        message: 'This user is not archived.',
      });
    }

    const clash = await this.repository.findLiveUserByLogin(
      user.username,
      user.email,
      user.id,
    );

    if (clash) {
      throw new ConflictException({
        code: 'CODE_TAKEN',
        message: 'An active user with the same username or email exists.',
      });
    }

    await this.repository.restoreUser(user.id, actorUserId);

    return this.getUserProfile(user.id);
  }

  /*
   * POST /security/users/:id/unlock — ends a lockout (failed logins)
   * before locked_until.
   */
  async unlockUser(
    userId: string,
    actorUserId: string,
  ): Promise<SecurityUserProfile> {
    if ((await this.repository.unlockUser(userId, actorUserId)) === 0) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User was not found.',
      });
    }

    return this.getUserProfile(userId);
  }

  /*
   * A3 — the restaurant always keeps at least one active owner.
   */
  private async assertNotLastOwner(userId: string): Promise<void> {
    if (!(await this.repository.userHasActiveRole(userId, 'OWNER'))) {
      return;
    }

    if ((await this.repository.countOtherActiveOwners(userId)) === 0) {
      throw new ConflictException({
        code: 'LAST_OWNER',
        message: 'This is the last owner of the restaurant.',
      });
    }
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

    this.assertNotSystemRole(role);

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

    await this.notifyRoleChanged(role, 'permissions', actorUserId);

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

    this.assertNotSystemRole(role);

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

      await this.notifyRoleChanged(role, 'parent', actorUserId);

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

    await this.notifyRoleChanged(role, 'parent', actorUserId);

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

    await this.assertAccountingRoleAuthority(role.code, actorUserId, {
      scope_type: dto.scope_type,
      scope_ids: scopeIds,
    });

    await this.assertCfoActorMayHandle(role.code, actorUserId);
    await this.assertCfoSingleRole(userId, role.code);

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

    await this.notifications.notifySafe({
      type: 'security.role_assigned',
      params: {
        role_name: role.name,
        role_code: role.code,
        scope_type: dto.scope_type,
        branch_count: assignments.filter((row) => row.branch_id !== null)
          .length,
      },
      entity: { kind: 'user', id: userId, label: user.full_name },
      actorUserId,
      recipients: { userIds: [userId] },
    });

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

    const assignedRole = await this.repository.findRoleById(assignment.role_id);

    if (assignedRole?.code === 'OWNER') {
      await this.assertNotLastOwner(userId);
    }

    if (assignedRole) {
      await this.assertAccountingRoleAuthority(assignedRole.code, actorUserId);
      await this.assertCfoActorMayHandle(assignedRole.code, actorUserId);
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

    const revokedRole = await this.repository.findRoleById(
      revokedAssignment.role_id,
    );

    await this.notifications.notifySafe({
      type: 'security.role_revoked',
      params: {
        role_name: revokedRole?.name ?? null,
        role_code: revokedRole?.code ?? null,
        scope_type: revokedAssignment.scope_type,
      },
      entity: { kind: 'user', id: userId },
      branchId: revokedAssignment.branch_id,
      actorUserId,
      recipients: { userIds: [userId] },
    });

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
