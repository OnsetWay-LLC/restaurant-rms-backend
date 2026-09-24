import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';
import { createHash } from 'node:crypto';

import { AuthorizationRepository } from './authorization.repository';

import type {
  AuthorizationAssignment,
  AuthorizationContext,
} from './authorization.types';

@Injectable()
export class AuthorizationContextService {
  constructor(
    private readonly authorizationRepository: AuthorizationRepository,
  ) {}

  async getContext(
    userId: string,
    trx?: Knex.Transaction,
  ): Promise<AuthorizationContext> {
    const rows =
      await this.authorizationRepository.findActiveAuthorizationRowsByUser(
        userId,
        trx,
      );

    /*
     * Each permission returned from the repository is a separate row.
     *
     * Inherited role permissions use the same original assignment_id,
     * so we group all direct + inherited permissions back into the
     * original user assignment.
     */
    const assignmentsById = new Map<string, AuthorizationAssignment>();

    for (const row of rows) {
      let assignment = assignmentsById.get(row.assignment_id);

      if (!assignment) {
        assignment = {
          assignment_id: row.assignment_id,

          role_id: row.role_id,

          role_code: row.role_code,

          role_name: row.role_name,

          requires_mfa: row.requires_mfa,

          scope_type: row.scope_type,

          branch_id: row.branch_id,

          station_id: row.station_id,

          permissions: [],
        };

        assignmentsById.set(row.assignment_id, assignment);
      }

      /*
       * MFA requirement is inherited.
       *
       * If the directly assigned role OR any parent role
       * requires MFA, the assignment requires MFA.
       */
      assignment.requires_mfa = assignment.requires_mfa || row.requires_mfa;

      /*
       * A role may exist without permissions because the repository
       * uses LEFT JOIN.
       */
      if (row.permission_code && row.permission_effect) {
        /*
         * Avoid identical duplicate permissions coming from
         * multiple inheritance levels.
         *
         * Important:
         *
         * ALLOW and DENY for the same permission are intentionally
         * allowed to coexist because PermissionGuard applies
         * DENY precedence.
         */
        const alreadyExists = assignment.permissions.some(
          (permission) =>
            permission.code === row.permission_code &&
            permission.effect === row.permission_effect,
        );

        if (!alreadyExists) {
          assignment.permissions.push({
            code: row.permission_code,

            effect: row.permission_effect,
          });
        }
      }
    }

    const assignments = Array.from(assignmentsById.values());

    /*
     * Stable sorting is required so the same authorization state
     * always produces the same perm_hash.
     */
    for (const assignment of assignments) {
      assignment.permissions.sort((a, b) => {
        const codeComparison = a.code.localeCompare(b.code);

        if (codeComparison !== 0) {
          return codeComparison;
        }

        return a.effect.localeCompare(b.effect);
      });
    }

    assignments.sort((a, b) => {
      const roleComparison = a.role_code.localeCompare(b.role_code);

      if (roleComparison !== 0) {
        return roleComparison;
      }

      const scopeComparison = a.scope_type.localeCompare(b.scope_type);

      if (scopeComparison !== 0) {
        return scopeComparison;
      }

      const branchComparison = (a.branch_id ?? '').localeCompare(
        b.branch_id ?? '',
      );

      if (branchComparison !== 0) {
        return branchComparison;
      }

      return (a.station_id ?? '').localeCompare(b.station_id ?? '');
    });

    /*
     * roles[] contains directly assigned roles only.
     *
     * Parent roles contribute inherited authority but they are not
     * additional user assignments.
     */
    const roles = Array.from(
      new Set(assignments.map((assignment) => assignment.role_code)),
    ).sort();

    /*
     * Explicit branch IDs from branch/station assignments.
     */
    const explicitlyAllowedBranches = Array.from(
      new Set(
        assignments
          .map((assignment) => assignment.branch_id)
          .filter((branchId): branchId is string => branchId !== null),
      ),
    ).sort();

    /*
     * Tenant scope means restaurant-wide scope because each
     * restaurant has its own database.
     */
    const hasTenantScope = assignments.some(
      (assignment) => assignment.scope_type === 'tenant',
    );

    const allowedBranches = hasTenantScope
      ? await this.authorizationRepository.findAllBranchIds(trx)
      : explicitlyAllowedBranches;

    /*
     * Direct or inherited role can require MFA.
     */
    const requiresMfa = assignments.some(
      (assignment) => assignment.requires_mfa,
    );

    const permHash = this.calculatePermissionHash(assignments);

    return {
      user_id: userId,

      roles,

      assignments,

      allowed_branches: allowedBranches,

      has_tenant_scope: hasTenantScope,

      requires_mfa: requiresMfa,

      perm_hash: permHash,
    };
  }

  private calculatePermissionHash(
    assignments: AuthorizationAssignment[],
  ): string {
    /*
     * Everything that affects authority must participate in the hash.
     *
     * Therefore inherited permissions and inherited MFA requirements
     * automatically change perm_hash.
     */
    const canonicalAuthority = assignments.map((assignment) => ({
      role: assignment.role_code,

      requires_mfa: assignment.requires_mfa,

      scope_type: assignment.scope_type,

      branch_id: assignment.branch_id,

      station_id: assignment.station_id,

      permissions: assignment.permissions.map((permission) => ({
        code: permission.code,

        effect: permission.effect,
      })),
    }));

    return createHash('sha256')
      .update(JSON.stringify(canonicalAuthority))
      .digest('hex');
  }
}
