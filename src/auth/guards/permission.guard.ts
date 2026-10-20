import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';

import { Reflector } from '@nestjs/core';

import type { Request } from 'express';

import type { AuthenticatedUserContext } from '../authenticated-user.types';

import type { AuthorizationAssignment } from '../authorization/authorization.types';

import type { DataScope } from '../authorization/data-scope';

import {
  PermissionRequirement,
  PermissionValueSource,
  REQUIRED_PERMISSION_KEY,
} from '../decorators/require-permission.decorator';

type AuthenticatedRequest = Request & {
  auth?: AuthenticatedUserContext;
  dataScope?: DataScope;
};

@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requirement = this.reflector.getAllAndOverride<PermissionRequirement>(
      REQUIRED_PERMISSION_KEY,
      [context.getHandler(), context.getClass()],
    );

    /*
     * Route عليها PermissionGuard
     * لكن ما عليها RequirePermission.
     *
     * ما في requirement.
     */
    if (!requirement) {
      return true;
    }

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();

    const auth = request.auth;

    if (!auth) {
      throw new Error('PermissionGuard must run after JwtAuthGuard.');
    }

    /*
     * scope 'any' — FR-SEC-004 / FR-SEC-023.
     * Allowed when the permission is granted at tenant scope or on at
     * least one branch. The visible branches are attached to the request
     * for list filtering. Existing scopes below are unchanged.
     */
    if (requirement.scope === 'any') {
      request.dataScope = this.resolveDataScope(
        auth.authorization.assignments,
        requirement.code,
      );

      return true;
    }

    let branchId: string | null = null;

    let stationId: string | null = null;

    if (requirement.scope === 'branch' || requirement.scope === 'station') {
      branchId = this.readValue(
        request,
        requirement.branchSource,
        requirement.branchKey,
      );

      if (!branchId) {
        throw new ForbiddenException({
          statusCode: HttpStatus.FORBIDDEN,

          code: 'BRANCH_SCOPE_REQUIRED',

          message: 'Branch scope is required for this operation.',
        });
      }
    }

    if (requirement.scope === 'station') {
      stationId = this.readValue(
        request,
        requirement.stationSource,
        requirement.stationKey,
      );

      if (!stationId) {
        throw new ForbiddenException({
          statusCode: HttpStatus.FORBIDDEN,

          code: 'STATION_SCOPE_REQUIRED',

          message: 'Station scope is required for this operation.',
        });
      }
    }

    /*
     * نأخذ فقط Assignments
     * التي تنطبق على Target Scope.
     */
    const applicableAssignments = auth.authorization.assignments.filter(
      (assignment) => {
        /*
         * Restaurant-wide role
         * تطبق على كل شيء داخل
         * Restaurant DB.
         */
        if (assignment.scope_type === 'tenant') {
          return true;
        }

        if (requirement.scope === 'tenant') {
          /*
           * Branch role لا تعطي
           * Restaurant-wide authority.
           */
          return false;
        }

        if (assignment.scope_type === 'branch') {
          return assignment.branch_id === branchId;
        }

        if (
          requirement.scope === 'station' &&
          assignment.scope_type === 'station'
        ) {
          return (
            assignment.branch_id === branchId &&
            assignment.station_id === stationId
          );
        }

        return false;
      },
    );

    /*
     * نجمع كل Grants الخاصة
     * بالPermission المطلوبة.
     */
    const grants = applicableAssignments
      .flatMap((assignment) => assignment.permissions)
      .filter((permission) => permission.code === requirement.code);

    /*
     * Explicit DENY يغلب ALLOW.
     */
    const hasDeny = grants.some((grant) => grant.effect === 'deny');

    if (hasDeny) {
      throw this.forbidden(requirement.code, requirement.scope);
    }

    const hasAllow = grants.some((grant) => grant.effect === 'allow');

    if (!hasAllow) {
      throw this.forbidden(requirement.code, requirement.scope);
    }

    return true;
  }

  /*
   * Same precedence as the existing scopes:
   * - tenant DENY blocks everything.
   * - tenant ALLOW → all branches, minus branches with an explicit DENY.
   * - otherwise → union of branches with ALLOW and without DENY.
   * Station assignments do not grant branch-wide data visibility.
   */
  resolveDataScope(
    assignments: AuthorizationAssignment[],
    permissionCode: string,
  ): DataScope {
    let tenantAllow = false;
    let tenantDeny = false;

    const branchAllow = new Set<string>();
    const branchDeny = new Set<string>();

    for (const assignment of assignments) {
      if (assignment.scope_type === 'station') {
        continue;
      }

      for (const grant of assignment.permissions) {
        if (grant.code !== permissionCode) {
          continue;
        }

        if (assignment.scope_type === 'tenant') {
          if (grant.effect === 'deny') {
            tenantDeny = true;
          } else {
            tenantAllow = true;
          }

          continue;
        }

        if (!assignment.branch_id) {
          continue;
        }

        if (grant.effect === 'deny') {
          branchDeny.add(assignment.branch_id);
        } else {
          branchAllow.add(assignment.branch_id);
        }
      }
    }

    if (tenantDeny) {
      throw this.forbidden(permissionCode, 'any');
    }

    if (tenantAllow) {
      return {
        all_branches: true,
        branch_ids: [],
        excluded_branch_ids: [...branchDeny],
      };
    }

    const branchIds = [...branchAllow].filter(
      (branchId) => !branchDeny.has(branchId),
    );

    if (branchIds.length === 0) {
      throw this.forbidden(permissionCode, 'any');
    }

    return {
      all_branches: false,
      branch_ids: branchIds,
      excluded_branch_ids: [],
    };
  }

  private readValue(
    request: Request,
    source: PermissionValueSource,
    key: string,
  ): string | null {
    let value: unknown;

    if (source === 'params') {
      value = request.params?.[key];
    } else if (source === 'query') {
      value = request.query?.[key];
    } else {
      const body = request.body as Record<string, unknown> | undefined;

      value = body?.[key];
    }

    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  /*
   * required_permission / scope tell the frontend what is missing
   * (scope 'tenant' = needed at restaurant level; 'any' = on any branch).
   */
  private forbidden(permissionCode: string, scope: string): ForbiddenException {
    return new ForbiddenException({
      statusCode: HttpStatus.FORBIDDEN,

      code: 'PERMISSION_DENIED',

      message: `Permission '${permissionCode}' is required.`,

      required_permission: permissionCode,

      scope,
    });
  }
}
