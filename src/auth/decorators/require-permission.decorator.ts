import { SetMetadata } from '@nestjs/common';

export const REQUIRED_PERMISSION_KEY = 'auth.required_permission';

/*
 * tenant  → permission required at restaurant-wide scope.
 * branch  → permission required on the branch given in the request.
 * station → permission required on the given branch + station.
 * any     → permission required at tenant OR on at least one branch;
 *           the guard resolves the user's DataScope (visible branches)
 *           for list filtering (FR-SEC-004 / FR-SEC-023).
 */
export type PermissionScope = 'tenant' | 'branch' | 'station' | 'any';

export type PermissionValueSource = 'params' | 'body' | 'query';

export interface RequirePermissionOptions {
  scope?: PermissionScope;

  branchKey?: string;

  branchSource?: PermissionValueSource;

  stationKey?: string;

  stationSource?: PermissionValueSource;
}

export interface PermissionRequirement {
  code: string;

  scope: PermissionScope;

  branchKey: string;

  branchSource: PermissionValueSource;

  stationKey: string;

  stationSource: PermissionValueSource;
}

export function RequirePermission(
  code: string,
  options: RequirePermissionOptions = {},
) {
  const requirement: PermissionRequirement = {
    code,

    scope: options.scope ?? 'tenant',

    branchKey: options.branchKey ?? 'branchId',

    branchSource: options.branchSource ?? 'params',

    stationKey: options.stationKey ?? 'stationId',

    stationSource: options.stationSource ?? 'params',
  };

  return SetMetadata(REQUIRED_PERMISSION_KEY, requirement);
}
