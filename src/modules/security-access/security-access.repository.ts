import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  RolePermissionRecord,
  SecurityPermissionRecord,
  SecurityRoleRecord,
  UserRoleScopeAssignmentRecord,
} from './security-access.types';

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
      .select('id', 'code', 'name', 'owner_module', 'description', 'is_active')
      .where({
        is_active: true,
      })
      .orderBy('owner_module')
      .orderBy('code');
  }

  getRoles(): Promise<SecurityRoleRecord[]> {
    const knex = this.databaseService.getConnection();

    return knex<SecurityRoleRecord>('sec_roles')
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
      .where({
        is_active: true,
      })
      .orderBy('is_system_role', 'desc')
      .orderBy('code');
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
      .select('id', 'code', 'name', 'owner_module', 'description', 'is_active')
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
}
