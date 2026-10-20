import { Injectable } from '@nestjs/common';
import type {
  CallHandler,
  ExecutionContext,
  NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import type { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';

import { MenuChangesService } from './menu-changes.service';

const UUID = /^[0-9a-f-]{36}$/i;

function pick(source: unknown, key: string): string | null {
  if (typeof source !== 'object' || source === null) return null;

  const value = (source as Record<string, unknown>)[key];

  return typeof value === 'string' && UUID.test(value) ? value : null;
}

/*
 * 2.17 — after any successful change on the menu routes (not GET),
 * bump the menu version and tell the screens. The branch comes from
 * the request (branch_id / branchId) when there is one.
 */
@Injectable()
export class MenuChangedInterceptor implements NestInterceptor {
  constructor(private readonly changes: MenuChangesService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<Request>();

    if (request.method === 'GET') return next.handle();

    const branchId =
      pick(request.body, 'branch_id') ??
      pick(request.params, 'branchId') ??
      pick(request.query, 'branch_id');

    return next.handle().pipe(
      tap(() => {
        void this.changes.touch(branchId);
      }),
    );
  }
}
