import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import { from, Observable } from 'rxjs';
import { map, mergeMap } from 'rxjs/operators';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

import { FieldSecurityService } from './field-security.service';
import { normalizedRoutePath } from './sec-route';

type FlsRequest = Request & { auth?: AuthenticatedUserContext };

/*
 * Field level security (FR-SEC-024 / FR-SEC-018): response fields are
 * hidden or masked and writes of protected fields are refused, per role,
 * for the routes of the registered resources. Global; a request that is
 * not covered by any rule costs one cached lookup. The OWNER role is
 * exempt, so a wrong rule can never lock the owner out.
 */
@Injectable()
export class FieldSecurityInterceptor implements NestInterceptor {
  constructor(private readonly fields: FieldSecurityService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest<FlsRequest>();
    const user = req.auth;
    const path = normalizedRoutePath(req);

    if (
      !user ||
      path === null ||
      path.startsWith('/security/field-permissions')
    ) {
      return next.handle();
    }

    const resource = this.fields.resourceForPath(path);

    if (!resource || user.authorization.roles.includes('OWNER')) {
      return next.handle();
    }

    const roleIds = user.authorization.assignments.map(
      (assignment) => assignment.role_id,
    );

    return from(this.fields.effectiveFor(resource.code, roleIds)).pipe(
      mergeMap((rules) => {
        if (rules.size === 0) {
          return next.handle();
        }

        if (['POST', 'PUT', 'PATCH'].includes(req.method.toUpperCase())) {
          const blocked = this.fields.blockedWrites(req.body as unknown, rules);

          if (blocked.length > 0) {
            throw new ForbiddenException({
              code: 'FIELD_NOT_WRITABLE',
              message: 'You may not write one or more of these fields.',
              fields: blocked,
            });
          }
        }

        return next
          .handle()
          .pipe(map((body: unknown) => this.fields.apply(body, rules)));
      }),
    );
  }
}
