import { applyDecorators, SetMetadata, UseGuards } from '@nestjs/common';

import {
  SELF_SERVICE_KEY,
  SelfServiceGuard,
} from '../guards/self-service.guard';
import type {
  SelfServiceMode,
  SelfServiceRequirement,
} from '../guards/self-service.guard';

/*
 * HR self-service route (see SelfServiceGuard). `code` is the
 * permission needed to act for another employee.
 * Replaces RequirePermission on the route; the class-level
 * PermissionGuard lets it through (no RequirePermission metadata).
 */
export function SelfService(
  code: string,
  mode: SelfServiceMode,
  options: { targetKey?: string; targetSource?: 'body' | 'query' } = {},
) {
  const requirement: SelfServiceRequirement = {
    code,
    mode,
    targetKey: options.targetKey ?? 'employee_id',
    targetSource: options.targetSource ?? 'body',
  };

  return applyDecorators(
    SetMetadata(SELF_SERVICE_KEY, requirement),
    UseGuards(SelfServiceGuard),
  );
}
