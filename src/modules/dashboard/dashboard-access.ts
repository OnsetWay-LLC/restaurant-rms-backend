import { ForbiddenException, HttpStatus } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import type { PermissionGuard } from '../../auth/guards/permission.guard';

/* does any assignment of the caller grant the permission (allow, no deny)? */
export function holds(user: AuthenticatedUserContext, code: string): boolean {
  let allow = false;

  for (const assignment of user.authorization.assignments) {
    for (const grant of assignment.permissions) {
      if (grant.code !== code) continue;

      if (grant.effect === 'deny') return false;

      allow = true;
    }
  }

  return allow;
}

export function forbidden(): ForbiddenException {
  return new ForbiddenException({
    statusCode: HttpStatus.FORBIDDEN,
    code: 'FORBIDDEN',
    message: 'You do not have access to this part of the dashboard.',
  });
}

/*
 * The visible branches when any one of the codes is enough: the union of the
 * scopes of the codes the caller holds. 403 FORBIDDEN when he holds none.
 */
export function resolveScope(
  guard: PermissionGuard,
  user: AuthenticatedUserContext,
  codes: string[],
): DataScope {
  const scopes: DataScope[] = [];

  for (const code of codes) {
    try {
      scopes.push(guard.resolveDataScope(user.authorization.assignments, code));
    } catch {
      /* this code is not granted: try the next */
    }
  }

  if (scopes.length === 0) throw forbidden();

  const all = scopes.filter((scope) => scope.all_branches);

  if (all.length > 0) {
    const excluded = all
      .map((scope) => scope.excluded_branch_ids)
      .reduce((left, right) => left.filter((id) => right.includes(id)));

    return {
      all_branches: true,
      branch_ids: [],
      excluded_branch_ids: excluded,
    };
  }

  return {
    all_branches: false,
    branch_ids: [...new Set(scopes.flatMap((scope) => scope.branch_ids))],
    excluded_branch_ids: [],
  };
}
