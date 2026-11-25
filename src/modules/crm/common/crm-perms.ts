import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

/*
 * The customer file is shared by all branches, so a second permission
 * inside a service is checked at any scope: granted somewhere and never
 * denied at tenant level.
 */
export function hasCrmPermission(
  user: AuthenticatedUserContext,
  code: string,
): boolean {
  let allowed = false;

  for (const assignment of user.authorization.assignments) {
    if (assignment.scope_type === 'station') continue;

    for (const grant of assignment.permissions) {
      if (grant.code !== code) continue;
      if (grant.effect === 'deny' && assignment.scope_type === 'tenant') {
        return false;
      }
      if (grant.effect !== 'deny') allowed = true;
    }
  }

  return allowed;
}
