import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import { tryHardDelete } from '../../common/database/hard-delete';

import type {
  CreateSecurityUserRecord,
  RolePermissionRecord,
  SecurityPermissionRecord,
  SecurityRoleRecord,
  SecurityUserListFilters,
  SecurityUserListItem,
  SecurityUserProfile,
  SecurityUserRoleAssignmentRow,
  UpdateSecurityUserRecord,
  UserRoleScopeAssignmentRecord,
} from './security-access.types';

/*
 * Safe user columns.
 *
 * Never add password_hash, pin_hash or mfa_secret_ref here.
 */
const USER_LIST_COLUMNS = [
  'id',
  'username',
  'email',
  'email_verified_at',
  'phone',
  'full_name',
  'status',
  'default_branch_id',
  'mfa_enabled',
  'last_login_at',
  'created_at',
] as const;

const USER_PROFILE_COLUMNS = [
  'id',
  'employee_id',
  'username',
  'email',
  'email_verified_at',
  'phone',
  'full_name',
  'status',
  'default_branch_id',
  'locale_code',
  'mfa_enabled',
  'must_change_password',
  'last_login_at',
  'locked_until',
  'deactivated_at',
  'deactivated_reason',
  'archived_at',
  'created_at',
  'updated_at',
] as const;

export type SecurityUserListRow = Omit<SecurityUserListItem, 'roles'>;

export interface UserRoleCodeRow {
  user_id: string;
  role_code: string;
}

const APP_SCHEMA = 'app';

interface RoleInheritanceCycleRawResult {
  rows: Array<{
    exists: number;
  }>;
}

@Injectable()
export class SecurityAccessRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  getPermissions(): Promise<SecurityPermissionRecord[]> {
    const knex = this.databaseService.getConnection();

    return knex<SecurityPermissionRecord>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select(
        'id',
        'code',
        'name',
        'owner_module',
        'description',
        'is_active',
        'tenant_only',
      )
      .where({
        is_active: true,
      })
      .orderBy('owner_module')
      .orderBy('code');
  }

  getRoles(
    status: 'active' | 'archived' | 'all' = 'active',
  ): Promise<SecurityRoleRecord[]> {
    const knex = this.databaseService.getConnection();

    const query = knex<SecurityRoleRecord>('sec_roles')
      .withSchema(APP_SCHEMA)
      .select(
        'id',
        'code',
        'name',
        'description',
        'is_system_role',
        'is_active',
        'requires_mfa',
        'parent_role_id',
      )
      .orderBy('is_system_role', 'desc')
      .orderBy('code');

    if (status === 'active') query.where({ is_active: true });
    if (status === 'archived') query.where({ is_active: false });

    return query;
  }

  /* A11: an active role that already uses this name (other than excludeId). */
  async findActiveRoleByName(
    name: string,
    excludeId: string,
  ): Promise<{ id: string } | undefined> {
    const row: unknown = await this.databaseService
      .getConnection()('sec_roles')
      .withSchema(APP_SCHEMA)
      .select('id')
      .where({ is_active: true })
      .whereRaw('lower(name) = lower(?)', [name])
      .whereNot('id', excludeId)
      .first();

    return row as { id: string } | undefined;
  }

  async restoreRole(roleId: string, actorUserId: string): Promise<void> {
    await this.databaseService
      .getConnection()('sec_roles')
      .withSchema(APP_SCHEMA)
      .where({ id: roleId })
      .update({
        is_active: true,
        archived_at: null,
        updated_by: actorUserId,
        updated_at: new Date(),
      });
  }

  async findUserRestoreInfo(userId: string): Promise<
    | {
        id: string;
        username: string;
        email: string | null;
        archived_at: Date | null;
      }
    | undefined
  > {
    const row: unknown = await this.databaseService
      .getConnection()('sec_users')
      .withSchema(APP_SCHEMA)
      .select('id', 'username', 'email', 'archived_at')
      .where({ id: userId })
      .first();

    return row as
      | {
          id: string;
          username: string;
          email: string | null;
          archived_at: Date | null;
        }
      | undefined;
  }

  /* A11: another user who is NOT archived and has this username or email. */
  async findLiveUserByLogin(
    username: string,
    email: string | null,
    excludeId: string,
  ): Promise<{ id: string } | undefined> {
    const row: unknown = await this.databaseService
      .getConnection()('sec_users')
      .withSchema(APP_SCHEMA)
      .select('id')
      .whereNull('archived_at')
      .whereNot('id', excludeId)
      .where((b) => {
        b.whereRaw('lower(username) = lower(?)', [username]);
        if (email) b.orWhereRaw('lower(email) = lower(?)', [email]);
      })
      .first();

    return row as { id: string } | undefined;
  }

  /*
   * A11: bring an archived user back as ACTIVE. Role assignments that were
   * ended at archive time stay ended: an admin gives roles again on purpose.
   */
  async restoreUser(userId: string, actorUserId: string): Promise<void> {
    await this.databaseService
      .getConnection()('sec_users')
      .withSchema(APP_SCHEMA)
      .where({ id: userId })
      .update({
        status: 'active',
        deactivated_at: null,
        deactivated_reason: null,
        archived_at: null,
        updated_by: actorUserId,
        updated_at: new Date(),
      });
  }

  findRoleById(roleId: string): Promise<SecurityRoleRecord | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<SecurityRoleRecord>('sec_roles')
      .withSchema(APP_SCHEMA)
      .where({
        id: roleId,
      })
      .first();
  }

  async getRolePermissions(roleId: string): Promise<RolePermissionRecord[]> {
    const knex = this.databaseService.getConnection();

    const rows = await knex({
      rp: `${APP_SCHEMA}.sec_role_permissions`,
    })
      .innerJoin(
        {
          p: `${APP_SCHEMA}.sec_permissions`,
        },
        'p.id',
        'rp.permission_id',
      )
      .select([
        'p.id as permission_id',
        'p.code as permission_code',
        'p.name as permission_name',
        'p.owner_module',
        'rp.effect',
      ])
      .where('rp.role_id', roleId)
      .where('p.is_active', true)
      .orderBy('p.owner_module')
      .orderBy('p.code');

    return rows as RolePermissionRecord[];
  }

  /*
   * Pending_Changes F — owner-made roles: edit, clone, delete.
   */
  async updateRoleDetails(
    roleId: string,
    data: {
      name?: string;
      description?: string | null;
      requires_mfa?: boolean;
    },
    actorUserId: string,
  ): Promise<void> {
    await this.databaseService
      .getConnection()('sec_roles')
      .withSchema(APP_SCHEMA)
      .where({ id: roleId })
      .update({
        ...data,
        updated_by: actorUserId,
        updated_at: new Date(),
      });
  }

  async findRoleByName(name: string): Promise<SecurityRoleRecord | undefined> {
    return this.databaseService
      .getConnection()<SecurityRoleRecord>('sec_roles')
      .withSchema(APP_SCHEMA)
      .whereRaw('lower(name) = lower(?)', [name])
      .first();
  }

  cloneRole(
    sourceRoleId: string,
    data: {
      code: string;
      name: string;
      description: string | null;
      requires_mfa: boolean;
      parent_role_id: string | null;
    },
    actorUserId: string,
  ): Promise<string> {
    return this.databaseService.getConnection().transaction(async (trx) => {
      const inserted: unknown = await trx('sec_roles')
        .withSchema(APP_SCHEMA)
        .insert({
          ...data,
          is_system_role: false,
          is_active: true,
          created_by: actorUserId,
        })
        .returning(['id']);

      const roleId = (inserted as { id: string }[])[0].id;

      await trx.raw(
        `
        INSERT INTO ${APP_SCHEMA}.sec_role_permissions
          (role_id, permission_id, effect, created_by)
        SELECT ?, permission_id, effect, ?
        FROM ${APP_SCHEMA}.sec_role_permissions
        WHERE role_id = ?
        `,
        [roleId, actorUserId, sourceRoleId],
      );

      return roleId;
    });
  }

  async countRoleUsage(roleId: string): Promise<{
    active_assignments: number;
    all_assignments: number;
    child_roles: number;
  }> {
    const knex = this.databaseService.getConnection();

    const [active, all, children]: unknown[] = await Promise.all([
      knex('sec_user_scope_assignments')
        .withSchema(APP_SCHEMA)
        .where({ role_id: roleId })
        .whereNull('effective_to')
        .count('* as count'),
      knex('sec_user_scope_assignments')
        .withSchema(APP_SCHEMA)
        .where({ role_id: roleId })
        .count('* as count'),
      knex('sec_roles')
        .withSchema(APP_SCHEMA)
        .where({ parent_role_id: roleId, is_active: true })
        .count('* as count'),
    ]);

    const toNumber = (rows: unknown): number =>
      Number((rows as { count: string }[])[0]?.count ?? 0);

    return {
      active_assignments: toNumber(active),
      all_assignments: toNumber(all),
      child_roles: toNumber(children),
    };
  }

  /*
   * A role never assigned is deleted (its permission rows go with it);
   * one with assignment history is archived (inactive, hidden).
   */
  deleteOrArchiveRole(
    roleId: string,
    hasHistory: boolean,
    actorUserId: string,
  ): Promise<boolean> {
    return this.databaseService.getConnection().transaction(async (trx) => {
      if (!hasHistory && (await tryHardDelete(trx, 'sec_roles', roleId))) {
        return true;
      }

      await trx('sec_roles')
        .withSchema(APP_SCHEMA)
        .where({ id: roleId })
        .update({
          is_active: false,
          archived_at: trx.fn.now(),
          updated_by: actorUserId,
          updated_at: trx.fn.now(),
        });

      return false;
    });
  }

  /*
   * A3 — other active users holding the OWNER role.
   */
  /*
   * Frontend issue 4.6 — clear a lockout by hand.
   */
  async unlockUser(userId: string, actorUserId: string): Promise<number> {
    return this.databaseService
      .getConnection()('sec_users')
      .withSchema(APP_SCHEMA)
      .where({ id: userId })
      .update({
        failed_login_count: 0,
        locked_until: null,
        updated_by: actorUserId,
        updated_at: new Date(),
      });
  }

  async countOtherActiveOwners(userId: string): Promise<number> {
    const rows: unknown = await this.databaseService
      .getConnection()('sec_user_scope_assignments as a')
      .withSchema(APP_SCHEMA)
      .innerJoin('sec_roles as r', 'r.id', 'a.role_id')
      .innerJoin('sec_users as u', 'u.id', 'a.user_id')
      .where('r.code', 'OWNER')
      .whereNull('a.effective_to')
      .where('u.status', 'active')
      .whereNull('u.archived_at')
      .whereNot('u.id', userId)
      .countDistinct('u.id as count');

    return Number((rows as { count: string }[])[0]?.count ?? 0);
  }

  /*
   * X2: the distinct codes of every role the user holds right now.
   */
  async getActiveRoleCodes(userId: string): Promise<string[]> {
    const rows: unknown = await this.databaseService
      .getConnection()('sec_user_scope_assignments as a')
      .withSchema(APP_SCHEMA)
      .innerJoin('sec_roles as r', 'r.id', 'a.role_id')
      .where('a.user_id', userId)
      .whereNull('a.effective_to')
      .distinct('r.code');

    return (rows as { code: string }[]).map((row) => row.code);
  }

  /* the user (other than excludingUserId) who holds the CFO role now */
  async findOtherActiveCfoHolder(
    excludingUserId: string,
  ): Promise<string | undefined> {
    const row: unknown = await this.databaseService
      .getConnection()('sec_user_scope_assignments as a')
      .withSchema(APP_SCHEMA)
      .innerJoin('sec_roles as r', 'r.id', 'a.role_id')
      .select('a.user_id')
      .where('r.code', 'CFO')
      .whereNull('a.effective_to')
      .whereNot('a.user_id', excludingUserId)
      .first();

    return (row as { user_id: string } | undefined)?.user_id;
  }

  async userHasActiveRole(userId: string, roleCode: string): Promise<boolean> {
    const row: unknown = await this.databaseService
      .getConnection()('sec_user_scope_assignments as a')
      .withSchema(APP_SCHEMA)
      .innerJoin('sec_roles as r', 'r.id', 'a.role_id')
      .select('a.id')
      .where('a.user_id', userId)
      .where('r.code', roleCode)
      .whereNull('a.effective_to')
      .first();

    return row !== undefined;
  }

  async findUserArchiveInfo(
    userId: string,
  ): Promise<
    | { id: string; last_login_at: Date | null; archived_at: Date | null }
    | undefined
  > {
    const row: unknown = await this.databaseService
      .getConnection()('sec_users')
      .withSchema(APP_SCHEMA)
      .select('id', 'last_login_at', 'archived_at')
      .where({ id: userId })
      .first();

    return row as
      | { id: string; last_login_at: Date | null; archived_at: Date | null }
      | undefined;
  }

  tryDeleteUser(trx: Knex.Transaction, userId: string): Promise<boolean> {
    return tryHardDelete(trx, 'sec_users', userId);
  }

  async archiveUser(
    trx: Knex.Transaction,
    userId: string,
    actorUserId: string,
  ): Promise<void> {
    const now = new Date();

    await trx('sec_user_scope_assignments')
      .withSchema(APP_SCHEMA)
      .where({ user_id: userId })
      .whereNull('effective_to')
      .update({ effective_to: now, updated_by: actorUserId, updated_at: now });

    await trx('sec_users').withSchema(APP_SCHEMA).where({ id: userId }).update({
      status: 'terminated',
      deactivated_at: now,
      deactivated_reason: 'archived',
      archived_at: now,
      updated_by: actorUserId,
      updated_at: now,
    });
  }

  async findRoleByCode(code: string): Promise<SecurityRoleRecord | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<SecurityRoleRecord>('sec_roles')
      .withSchema(APP_SCHEMA)
      .where({
        code,
      })
      .first();
  }

  async createRole(data: {
    code: string;
    name: string;
    description: string | null;
    requires_mfa: boolean;
  }): Promise<SecurityRoleRecord> {
    const knex = this.databaseService.getConnection();

    const [role] = await knex<SecurityRoleRecord>('sec_roles')
      .withSchema(APP_SCHEMA)
      .insert({
        code: data.code,
        name: data.name,
        description: data.description,
        requires_mfa: data.requires_mfa,

        is_system_role: false,
        is_active: true,
      })
      .returning([
        'id',
        'code',
        'name',
        'description',
        'is_system_role',
        'is_active',
        'requires_mfa',
        'parent_role_id',
      ]);

    return role;
  }

  async findPermissionsByCodes(
    permissionCodes: string[],
    trx?: Knex.Transaction,
  ): Promise<SecurityPermissionRecord[]> {
    if (permissionCodes.length === 0) {
      return [];
    }

    const knex = trx ?? this.databaseService.getConnection();

    return knex<SecurityPermissionRecord>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select(
        'id',
        'code',
        'name',
        'owner_module',
        'description',
        'is_active',
        'tenant_only',
      )
      .whereIn('code', permissionCodes)
      .where({
        is_active: true,
      });
  }

  async replaceRolePermissions(
    roleId: string,
    permissions: Array<{
      permission_id: string;
      effect: 'allow' | 'deny';
    }>,
  ): Promise<void> {
    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .where({
          role_id: roleId,
        })
        .delete();

      if (permissions.length === 0) {
        return;
      }

      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .insert(
          permissions.map((permission) => ({
            role_id: roleId,

            permission_id: permission.permission_id,

            effect: permission.effect,
          })),
        );
    });
  }

  /*
   * Checks whether assigning proposedParentRoleId as parent of roleId
   * would create a circular inheritance chain.
   *
   * Example:
   *
   * A -> B
   * B -> C
   *
   * Trying:
   *
   * C -> A
   *
   * must be rejected.
   */
  async wouldCreateRoleInheritanceCycle(
    roleId: string,
    proposedParentRoleId: string,
  ): Promise<boolean> {
    const knex = this.databaseService.getConnection();

    const result = await knex.raw<RoleInheritanceCycleRawResult>(
      `
        WITH RECURSIVE role_chain AS (
          SELECT
            role.id,
            role.parent_role_id,
            ARRAY[role.id]::uuid[] AS visited_roles

          FROM ${APP_SCHEMA}.sec_roles role

          WHERE role.id = ?

          UNION ALL

          SELECT
            parent_role.id,
            parent_role.parent_role_id,
            role_chain.visited_roles || parent_role.id

          FROM role_chain

          INNER JOIN ${APP_SCHEMA}.sec_roles parent_role
            ON parent_role.id = role_chain.parent_role_id

          WHERE NOT parent_role.id = ANY(role_chain.visited_roles)
        )

        SELECT 1 AS exists
        FROM role_chain
        WHERE id = ?
        LIMIT 1;
        `,
      [proposedParentRoleId, roleId],
    );

    return result.rows.length > 0;
  }

  async updateRoleParent(
    roleId: string,
    parentRoleId: string | null,
    actorUserId: string,
  ): Promise<void> {
    const knex = this.databaseService.getConnection();

    await knex('sec_roles')
      .withSchema(APP_SCHEMA)
      .where({
        id: roleId,
      })
      .update({
        parent_role_id: parentRoleId,
        updated_by: actorUserId,
        updated_at: knex.fn.now(),
      });
  }

  async findBranchesByIds(branchIds: string[]): Promise<Array<{ id: string }>> {
    if (branchIds.length === 0) {
      return [];
    }

    const knex = this.databaseService.getConnection();

    return knex<{ id: string }>('branches')
      .withSchema(APP_SCHEMA)
      .select('id')
      .whereIn('id', branchIds);
  }

  async createUserRoleAssignments(
    assignments: Array<{
      user_id: string;
      role_id: string;
      scope_type: 'tenant' | 'branch' | 'station';
      branch_id: string | null;
      station_id: string | null;
      created_by: string;
    }>,
  ): Promise<void> {
    if (assignments.length === 0) {
      return;
    }

    const knex = this.databaseService.getConnection();

    await knex('sec_user_scope_assignments')
      .withSchema(APP_SCHEMA)
      .insert(assignments)
      .onConflict()
      .ignore();
  }

  async getActiveUserRoleAssignments(
    userId: string,
    roleId: string,
  ): Promise<UserRoleScopeAssignmentRecord[]> {
    const knex = this.databaseService.getConnection();

    return knex<UserRoleScopeAssignmentRecord>('sec_user_scope_assignments')
      .withSchema(APP_SCHEMA)
      .select(
        'id',
        'user_id',
        'role_id',
        'scope_type',
        'branch_id',
        'station_id',
        'effective_from',
        'effective_to',
        'created_by',
        'updated_by',
        'created_at',
        'updated_at',
      )
      .where({
        user_id: userId,
        role_id: roleId,
      })
      .whereNull('effective_to')
      .orderBy('scope_type')
      .orderBy('branch_id');
  }

  async findUserRoleAssignmentById(
    userId: string,
    assignmentId: string,
  ): Promise<UserRoleScopeAssignmentRecord | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<UserRoleScopeAssignmentRecord>('sec_user_scope_assignments')
      .withSchema(APP_SCHEMA)
      .where({
        id: assignmentId,
        user_id: userId,
      })
      .first();
  }

  async revokeUserRoleAssignment(
    userId: string,
    assignmentId: string,
    actorUserId: string,
  ): Promise<UserRoleScopeAssignmentRecord | undefined> {
    const knex = this.databaseService.getConnection();

    const [assignment] = await knex<UserRoleScopeAssignmentRecord>(
      'sec_user_scope_assignments',
    )
      .withSchema(APP_SCHEMA)
      .where({
        id: assignmentId,
        user_id: userId,
      })
      .whereNull('effective_to')
      .update({
        effective_to: knex.fn.now(),
        updated_by: actorUserId,
        updated_at: knex.fn.now(),
      })
      .returning([
        'id',
        'user_id',
        'role_id',
        'scope_type',
        'branch_id',
        'station_id',
        'effective_from',
        'effective_to',
        'created_by',
        'updated_by',
        'created_at',
        'updated_at',
      ]);

    return assignment;
  }

  /*
   * ============================================
   * USERS (FR-SEC-001 — read endpoints)
   * ============================================
   */

  private applyUserListFilters(
    query: Knex.QueryBuilder,
    filters: Pick<SecurityUserListFilters, 'search' | 'status'>,
  ): void {
    const status = filters.status;

    if (status === 'archived') {
      query.whereNotNull('archived_at');
    } else if (status === 'all') {
      /* no archived filter, no status filter */
    } else {
      query.whereNull('archived_at');

      if (status !== undefined) {
        query.where('status', status);
      }
    }

    if (filters.search !== undefined && filters.search.trim().length > 0) {
      /*
       * Escape LIKE wildcards so user input is matched literally.
       */
      const escaped = filters.search.trim().replace(/[\\%_]/g, '\\$&');

      const pattern = `%${escaped}%`;

      query.where((builder) => {
        builder
          .whereILike('username', pattern)
          .orWhereILike('email', pattern)
          .orWhereILike('full_name', pattern)
          .orWhereILike('phone', pattern);
      });
    }
  }

  async findUsers(
    filters: SecurityUserListFilters,
  ): Promise<SecurityUserListRow[]> {
    const knex = this.databaseService.getConnection();

    const query = knex('sec_users')
      .withSchema(APP_SCHEMA)
      .select<SecurityUserListRow[]>([...USER_LIST_COLUMNS]);

    this.applyUserListFilters(query, filters);

    return query
      .orderBy('full_name', 'asc')
      .orderBy('id', 'asc')
      .limit(filters.limit)
      .offset(filters.offset);
  }

  async countUsers(
    filters: Pick<SecurityUserListFilters, 'search' | 'status'>,
  ): Promise<number> {
    const knex = this.databaseService.getConnection();

    const query = knex('sec_users').withSchema(APP_SCHEMA);

    this.applyUserListFilters(query, filters);

    const result = await query.count<{ count: string }[]>('* as count').first();

    return Number(result?.count ?? 0);
  }

  /*
   * Active directly-assigned role codes for many users at once
   * (avoids one query per user in the list endpoint).
   */
  async findActiveRoleCodesByUserIds(
    userIds: string[],
  ): Promise<UserRoleCodeRow[]> {
    if (userIds.length === 0) {
      return [];
    }

    const knex = this.databaseService.getConnection();

    return knex('sec_user_scope_assignments as usa')
      .withSchema(APP_SCHEMA)
      .innerJoin('sec_roles as r', 'r.id', 'usa.role_id')
      .distinct<UserRoleCodeRow[]>('usa.user_id', 'r.code as role_code')
      .whereIn('usa.user_id', userIds)
      .whereNull('usa.effective_to')
      .where('usa.effective_from', '<=', knex.fn.now())
      .where('r.is_active', true)
      .orderBy('r.code', 'asc');
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.databaseService.getConnection().transaction(handler);
  }

  /*
   * FR-SEC-001 — uniqueness checks (case-insensitive).
   */
  async userExistsByField(
    field: 'username' | 'email' | 'phone',
    value: string,
    excludeUserId?: string,
  ): Promise<boolean> {
    const knex = this.databaseService.getConnection();

    const query = knex('sec_users')
      .withSchema(APP_SCHEMA)
      .select('id')
      .whereRaw('lower(??) = lower(?)', [field, value]);

    if (excludeUserId) {
      query.whereNot('id', excludeUserId);
    }

    const row = (await query.first()) as { id: string } | undefined;

    return row !== undefined;
  }

  async branchExists(branchId: string): Promise<boolean> {
    const rows = await this.findBranchesByIds([branchId]);

    return rows.length > 0;
  }

  /*
   * users_limit (license entitlement). Locks the instance_limits row so two
   * concurrent requests cannot both take the last seat. No limits row =
   * no limit (local installs).
   */
  async assertUserSeatAvailable(trx: Knex.Transaction): Promise<void> {
    const limits = await trx('instance_limits')
      .withSchema(APP_SCHEMA)
      .select('users_limit')
      .forUpdate()
      .first<{ users_limit: number } | undefined>();

    if (!limits) {
      return;
    }

    const row = await trx('sec_users')
      .withSchema(APP_SCHEMA)
      .where('status', 'active')
      .whereNull('archived_at')
      .count<{ count: string }>({ count: '*' })
      .first();

    if (Number(row?.count ?? 0) >= limits.users_limit) {
      throw new UnprocessableEntityException({
        code: 'ENTITLEMENT_EXCEEDED',
        message: 'User limit has been reached.',
      });
    }
  }

  async createUser(
    data: CreateSecurityUserRecord,
  ): Promise<SecurityUserProfile> {
    const knex = this.databaseService.getConnection();

    return knex.transaction(async (trx) => {
      await this.assertUserSeatAvailable(trx);

      const [user] = await trx('sec_users')
        .withSchema(APP_SCHEMA)
        .insert(data)
        .returning<SecurityUserProfile[]>([...USER_PROFILE_COLUMNS]);

      if (!user) {
        throw new Error('Failed to create user.');
      }

      return user;
    });
  }

  async updateUser(
    userId: string,
    data: UpdateSecurityUserRecord,
    trx: Knex.Transaction,
  ): Promise<SecurityUserProfile | undefined> {
    const [user] = await trx('sec_users')
      .withSchema(APP_SCHEMA)
      .where('id', userId)
      .update(data)
      .returning<SecurityUserProfile[]>([...USER_PROFILE_COLUMNS]);

    return user;
  }

  /*
   * FR-SEC-007 — store a new password hash and clear
   * must_change_password.
   */
  async updateUserPassword(
    userId: string,
    passwordHash: string,
  ): Promise<void> {
    const knex = this.databaseService.getConnection();
    const now = new Date();

    await knex('sec_users').withSchema(APP_SCHEMA).where('id', userId).update({
      password_hash: passwordHash,
      password_changed_at: now,
      must_change_password: false,
      updated_by: userId,
      updated_at: now,
    });
  }

  async findUserProfileById(
    userId: string,
  ): Promise<SecurityUserProfile | undefined> {
    const knex = this.databaseService.getConnection();

    return knex('sec_users')
      .withSchema(APP_SCHEMA)
      .select([...USER_PROFILE_COLUMNS])
      .where('id', userId)
      .first<SecurityUserProfile | undefined>();
  }

  async findUserRoleAssignmentsDetailed(
    userId: string,
    includeRevoked: boolean,
  ): Promise<SecurityUserRoleAssignmentRow[]> {
    const knex = this.databaseService.getConnection();

    const query = knex('sec_user_scope_assignments as usa')
      .withSchema(APP_SCHEMA)
      .innerJoin('sec_roles as r', 'r.id', 'usa.role_id')
      .leftJoin('branches as b', 'b.id', 'usa.branch_id')
      .select<SecurityUserRoleAssignmentRow[]>(
        'usa.id as assignment_id',
        'r.id as role_id',
        'r.code as role_code',
        'r.name as role_name',
        'usa.scope_type',
        'usa.branch_id',
        'b.code as branch_code',
        'b.name as branch_name',
        'usa.station_id',
        'usa.effective_from',
        'usa.effective_to',
        'usa.created_by',
        'usa.created_at',
      )
      .where('usa.user_id', userId);

    if (!includeRevoked) {
      query.whereNull('usa.effective_to');
    }

    return query
      .orderByRaw('usa.effective_to IS NOT NULL')
      .orderBy('r.code', 'asc')
      .orderBy('b.code', 'asc')
      .orderBy('usa.effective_from', 'desc');
  }
}
