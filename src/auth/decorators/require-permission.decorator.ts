import { SetMetadata } from '@nestjs/common';

export const REQUIRED_PERMISSION_KEY = 'auth.required_permission';

export type PermissionScope = 'tenant' | 'branch' | 'station';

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
