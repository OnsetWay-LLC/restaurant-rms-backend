import { ForbiddenException, HttpStatus } from '@nestjs/common';

import type { AuthorizationAssignment } from './authorization.types';
import type { DataScope } from './data-scope';

/*
 * A route that accepts ANY ONE of several permissions (for example
 * "pos.order.create OR pos.quicknote.manage") cannot use a single
 * @RequirePermission. It leaves the decorator off and calls
 * requireAnyOfScope() at the start of the handler instead.
 *
 * The rules are the same as PermissionGuard with scope 'any':
 * a tenant DENY blocks that permission, a tenant ALLOW sees every branch
 * (except the denied ones), otherwise only the allowed branches are seen.
 */
function scopeFor(
  assignments: AuthorizationAssignment[],
  code: string,
): DataScope | null {
  let tenantAllow = false;
  let tenantDeny = false;

  const allow = new Set<string>();
  const deny = new Set<string>();

  for (const assignment of assignments) {
    if (assignment.scope_type === 'station') {
      continue;
    }

    for (const grant of assignment.permissions) {
      if (grant.code !== code) {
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
        deny.add(assignment.branch_id);
      } else {
        allow.add(assignment.branch_id);
      }
    }
  }

  if (tenantDeny) {
    return null;
  }

  if (tenantAllow) {
    return {
      all_branches: true,
      branch_ids: [],
      excluded_branch_ids: [...deny],
    };
  }

  const branchIds = [...allow].filter((branchId) => !deny.has(branchId));

  if (branchIds.length === 0) {
    return null;
  }

  return {
    all_branches: false,
    branch_ids: branchIds,
    excluded_branch_ids: [],
  };
}

/* null when none of the permissions is granted */
export function resolveAnyOfScope(
  assignments: AuthorizationAssignment[],
  codes: string[],
): DataScope | null {
  const scopes = codes
    .map((code) => scopeFor(assignments, code))
    .filter((scope): scope is DataScope => scope !== null);

  if (scopes.length === 0) {
    return null;
  }

  const wide = scopes.filter((scope) => scope.all_branches);

  if (wide.length > 0) {
    /* a branch stays hidden only if every wide permission hides it */
    const excluded = wide[0].excluded_branch_ids.filter((branchId) =>
      wide.every((scope) => scope.excluded_branch_ids.includes(branchId)),
    );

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

/* 403 PERMISSION_DENIED, listing the accepted permissions */
export function requireAnyOfScope(
  assignments: AuthorizationAssignment[],
  codes: string[],
): DataScope {
  const scope = resolveAnyOfScope(assignments, codes);

  if (!scope) {
    throw new ForbiddenException({
      statusCode: HttpStatus.FORBIDDEN,
      code: 'PERMISSION_DENIED',
      message: `One of these permissions is required: ${codes.join(', ')}.`,
      required_permission: codes[0],
      required_any_of: codes,
      scope: 'any',
    });
  }

  return scope;
}
