import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  AuthorizationScopeType,
  PermissionEffect,
} from './authorization.types';

const APP_SCHEMA = 'app';

export interface AuthorizationRow {
  assignment_id: string;

  role_id: string;
  role_code: string;
  role_name: string;

  requires_mfa: boolean;

  scope_type: AuthorizationScopeType;

  branch_id: string | null;
  station_id: string | null;

  permission_code: string | null;
  permission_effect: PermissionEffect | null;
}

/*
 * PostgreSQL raw query result shape.
 *
 * Typing this explicitly prevents knex.raw() result
 * from being treated as any.
 */
interface AuthorizationRawResult {
  rows: AuthorizationRow[];
}

@Injectable()
export class AuthorizationRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  async findActiveAuthorizationRowsByUser(
    userId: string,
    trx?: Knex.Transaction,
  ): Promise<AuthorizationRow[]> {
    const knex = trx ?? this.databaseService.getConnection();

    const now = new Date();

    /*
     * Start from the directly assigned role.
     *
     * Then walk upward through parent_role_id.
     *
     * Important:
     * - Inherited roles do not create extra user assignments.
     * - Parent permissions keep the scope of the original assignment.
     * - visited_roles protects the resolver from circular data.
     */
    const result = await knex.raw<AuthorizationRawResult>(
      `
      WITH RECURSIVE role_tree AS (
        SELECT
          usa.id AS assignment_id,

          assigned_role.id AS assigned_role_id,
          assigned_role.code AS assigned_role_code,
          assigned_role.name AS assigned_role_name,

          assigned_role.id AS source_role_id,
          assigned_role.parent_role_id AS source_parent_role_id,
          assigned_role.requires_mfa AS source_requires_mfa,

          usa.scope_type,
          usa.branch_id,
          usa.station_id,

          ARRAY[assigned_role.id]::uuid[] AS visited_roles

        FROM ${APP_SCHEMA}.sec_user_scope_assignments usa

        INNER JOIN ${APP_SCHEMA}.sec_roles assigned_role
          ON assigned_role.id = usa.role_id

        WHERE usa.user_id = ?
          AND assigned_role.is_active = TRUE
          AND usa.effective_from <= ?
          AND (
            usa.effective_to IS NULL
            OR usa.effective_to > ?
          )

        UNION ALL

        SELECT
          role_tree.assignment_id,

          role_tree.assigned_role_id,
          role_tree.assigned_role_code,
          role_tree.assigned_role_name,

          parent_role.id AS source_role_id,
          parent_role.parent_role_id AS source_parent_role_id,
          parent_role.requires_mfa AS source_requires_mfa,

          role_tree.scope_type,
          role_tree.branch_id,
          role_tree.station_id,

          role_tree.visited_roles || parent_role.id

        FROM role_tree

        INNER JOIN ${APP_SCHEMA}.sec_roles parent_role
          ON parent_role.id = role_tree.source_parent_role_id

        WHERE parent_role.is_active = TRUE
          AND NOT parent_role.id = ANY(role_tree.visited_roles)
      )

      SELECT
        role_tree.assignment_id,

        role_tree.assigned_role_id AS role_id,
        role_tree.assigned_role_code AS role_code,
        role_tree.assigned_role_name AS role_name,

        role_tree.source_requires_mfa AS requires_mfa,

        role_tree.scope_type,
        role_tree.branch_id,
        role_tree.station_id,

        permission.code AS permission_code,
        role_permission.effect AS permission_effect

      FROM role_tree

      LEFT JOIN ${APP_SCHEMA}.sec_role_permissions role_permission
        ON role_permission.role_id = role_tree.source_role_id

      LEFT JOIN ${APP_SCHEMA}.sec_permissions permission
        ON permission.id = role_permission.permission_id
        AND permission.is_active = TRUE

      ORDER BY
        role_tree.assignment_id,
        permission.code;
      `,
      [userId, now, now],
    );

    return result.rows;
  }

  async findAllBranchIds(trx?: Knex.Transaction): Promise<string[]> {
    const knex = trx ?? this.databaseService.getConnection();

    const rows = await knex('branches')
      .withSchema(APP_SCHEMA)
      .select<{ id: string }[]>('id')
      .orderBy('id', 'asc');

    return rows.map((row) => row.id);
  }
}
