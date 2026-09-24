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

import {
  PermissionRequirement,
  PermissionValueSource,
  REQUIRED_PERMISSION_KEY,
} from '../decorators/require-permission.decorator';

type AuthenticatedRequest = Request & {
  auth?: AuthenticatedUserContext;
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
      throw this.forbidden(requirement.code);
    }

    const hasAllow = grants.some((grant) => grant.effect === 'allow');

    if (!hasAllow) {
      throw this.forbidden(requirement.code);
    }

    return true;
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

  private forbidden(permissionCode: string): ForbiddenException {
    return new ForbiddenException({
      statusCode: HttpStatus.FORBIDDEN,

      code: 'PERMISSION_DENIED',

      message: `Permission '${permissionCode}' is required.`,
    });
  }
}
