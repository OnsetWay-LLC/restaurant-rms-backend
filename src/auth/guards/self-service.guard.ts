import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';

import { Reflector } from '@nestjs/core';

import type { Request } from 'express';

import { DatabaseService } from '../../database/database.service';

import type { AuthenticatedUserContext } from '../authenticated-user.types';

import type { AuthorizationAssignment } from '../authorization/authorization.types';

import type { DataScope } from '../authorization/data-scope';

import { PermissionGuard } from './permission.guard';

export const SELF_SERVICE_KEY = 'auth.self_service';

/*
 * self   → the employee's own records only (no permission needed).
 * target → create with an optional employee id: own / missing → self,
 *          another employee → the permission is required.
 * action → action on an existing request: the permission keeps the
 *          old behavior; without it the caller must be a linked active
 *          employee (the service checks the request is his).
 */
export type SelfServiceMode = 'self' | 'target' | 'action';

export interface SelfServiceRequirement {
  code: string;
  mode: SelfServiceMode;
  targetKey: string;
  targetSource: 'body' | 'query';
}

type SelfServiceRequest = Request & {
  auth?: AuthenticatedUserContext;
  dataScope?: DataScope;
};

interface OwnEmployee {
  id: string;
  branch_id: string;
  employment_status: string;
}

const INACTIVE_STATUSES = ['terminated', 'suspended'];

/*
 * HR self-service: a user linked to an active employee works on his own
 * attendance / leaves / swaps / advances without a role permission.
 * Acting for another employee still needs the permission.
 */
@Injectable()
export class SelfServiceGuard implements CanActivate {
  private readonly permissionGuard: PermissionGuard;

  constructor(
    private readonly reflector: Reflector,
    private readonly databaseService: DatabaseService,
  ) {
    this.permissionGuard = new PermissionGuard(reflector);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requirement = this.reflector.get<SelfServiceRequirement | undefined>(
      SELF_SERVICE_KEY,
      context.getHandler(),
    );

    if (!requirement) {
      return true;
    }

    const request = context.switchToHttp().getRequest<SelfServiceRequest>();
    const auth = request.auth;

    if (!auth) {
      throw new Error('SelfServiceGuard must run after JwtAuthGuard.');
    }

    const assignments = auth.authorization.assignments;
    const own = await this.findOwnEmployee(auth.claims.sub);

    if (requirement.mode === 'target') {
      const targetId = this.readTarget(request, requirement);

      if (targetId && targetId !== own?.id) {
        request.dataScope = this.permissionGuard.resolveDataScope(
          assignments,
          requirement.code,
        );

        return true;
      }
    }

    if (requirement.mode === 'action') {
      const scope = this.tryResolve(assignments, requirement.code);

      if (scope) {
        request.dataScope = scope;

        return true;
      }
    }

    if (!own) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        code: 'EMPLOYEE_NOT_LINKED',
        message: 'Your user is not linked to an employee file.',
      });
    }

    if (INACTIVE_STATUSES.includes(own.employment_status)) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        code: 'EMPLOYEE_INACTIVE',
        message: 'Your employee file is not active.',
        employment_status: own.employment_status,
      });
    }

    request.dataScope = {
      all_branches: false,
      branch_ids: [own.branch_id],
      excluded_branch_ids: [],
    };

    return true;
  }

  private async findOwnEmployee(userId: string): Promise<OwnEmployee | null> {
    const row: unknown = await this.databaseService
      .getConnection()
      .from('app.sec_users as u')
      .join('app.hr_employees as e', 'e.id', 'u.employee_id')
      .where('u.id', userId)
      .first('e.id', 'e.branch_id', 'e.employment_status');

    return (row as OwnEmployee | undefined) ?? null;
  }

  private tryResolve(
    assignments: AuthorizationAssignment[],
    code: string,
  ): DataScope | null {
    try {
      return this.permissionGuard.resolveDataScope(assignments, code);
    } catch (error) {
      if (error instanceof ForbiddenException) {
        return null;
      }

      throw error;
    }
  }

  private readTarget(
    request: SelfServiceRequest,
    requirement: SelfServiceRequirement,
  ): string | null {
    const source =
      requirement.targetSource === 'query'
        ? (request.query as Record<string, unknown> | undefined)
        : (request.body as Record<string, unknown> | undefined);
    const value = source?.[requirement.targetKey];

    return typeof value === 'string' && value.length > 0 ? value : null;
  }
}
