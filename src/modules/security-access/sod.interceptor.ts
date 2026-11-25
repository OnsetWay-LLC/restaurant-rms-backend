import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import { from, Observable } from 'rxjs';
import { mergeMap, tap } from 'rxjs/operators';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

import { normalizedRoutePath } from './sec-route';
import { SodService } from './sod.service';

type SodRequest = Request & { auth?: AuthenticatedUserContext };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/*
 * Segregation of duties enforcement (FR-SEC-027), global:
 * - same_document rules: the action pair is matched by "METHOD route"
 *   (e.g. POST /accounting/journal-entries/:p/actions/approve). The first
 *   action leaves a marker, the second is refused (or only logged in warn
 *   mode) when the same user did the first on the same document.
 * - permission_pair rules: checked when a role is assigned to a user and
 *   when a role's permissions are replaced.
 */
@Injectable()
export class SodInterceptor implements NestInterceptor {
  private readonly logger = new Logger(SodInterceptor.name);

  constructor(private readonly sod: SodService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest<SodRequest>();
    const user = req.auth;
    const path = normalizedRoutePath(req);
    const method = req.method.toUpperCase();

    if (
      !user ||
      path === null ||
      !['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
    ) {
      return next.handle();
    }

    const action = `${method} ${path}`;
    const actor = { id: user.claims.sub, name: user.user.full_name };
    const params = Object.values(req.params);
    const paramKey = typeof params[0] === 'string' ? params[0] : null;
    const body = asRecord(req.body as unknown);

    return from(
      this.before(action, paramKey, body, actor, req.ip ?? null),
    ).pipe(
      mergeMap(() =>
        next.handle().pipe(
          tap({
            next: (result: unknown) => {
              const response = asRecord(result);
              const data = asRecord(response?.data) ?? response;
              const created =
                data && typeof data.id === 'string' ? data.id : null;

              void this.sod
                .markAfter(action, paramKey ?? created, actor.id)
                .catch((error: unknown) => {
                  this.logger.error(
                    `SoD marker failed: ${error instanceof Error ? error.message : String(error)}`,
                  );
                });
            },
          }),
        ),
      ),
    );
  }

  private async before(
    action: string,
    paramKey: string | null,
    body: Record<string, unknown> | null,
    actor: { id: string; name: string },
    ip: string | null,
  ): Promise<void> {
    await this.sod.checkBefore(action, paramKey, actor, ip);

    if (
      action === 'POST /security/users/:p/roles' &&
      paramKey !== null &&
      typeof body?.role_id === 'string' &&
      UUID_RE.test(body.role_id)
    ) {
      await this.sod.checkRoleAssignment(paramKey, body.role_id, actor, ip);
    }

    if (
      action === 'PUT /security/roles/:p/permissions' &&
      paramKey !== null &&
      Array.isArray(body?.permissions)
    ) {
      const codes: string[] = [];

      for (const entry of body.permissions as unknown[]) {
        const item = asRecord(entry);

        if (item && typeof item.code === 'string' && item.effect === 'allow') {
          codes.push(item.code.trim());
        }
      }

      await this.sod.checkRolePermissions(paramKey, codes, actor, ip);
    }
  }
}
