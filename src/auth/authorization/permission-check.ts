import type { AuthorizationAssignment } from './authorization.types';

/*
 * Checks a second permission inside a service, after the route guard
 * already passed (e.g. inv.movement.override_fefo on an issue).
 *
 * Same precedence as PermissionGuard (scope 'any'):
 * - tenant DENY blocks everything.
 * - tenant ALLOW → allowed, unless the target branch has a DENY.
 * - otherwise → the target branch must have ALLOW and no DENY.
 * branchId null (e.g. the parent warehouse) needs tenant scope.
 * Station assignments are ignored, as in the data scope.
 */
export function hasPermissionForBranch(
  assignments: AuthorizationAssignment[],
  permissionCode: string,
  branchId: string | null,
): boolean {
  let tenantAllow = false;
  let tenantDeny = false;
  let branchAllow = false;
  let branchDeny = false;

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

      if (branchId === null || assignment.branch_id !== branchId) {
        continue;
      }

      if (grant.effect === 'deny') {
        branchDeny = true;
      } else {
        branchAllow = true;
      }
    }
  }

  if (tenantDeny || branchDeny) {
    return false;
  }

  return tenantAllow || branchAllow;
}
