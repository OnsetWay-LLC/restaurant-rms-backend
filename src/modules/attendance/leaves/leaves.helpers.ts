import { ConflictException, ForbiddenException } from '@nestjs/common';

import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import type { AuthorizationAssignment } from '../../../auth/authorization/authorization.types';

import { addDays, dayOfWeekOf } from '../attendance.utils';

/*
 * The days a leave covers: calendar days, without the branch weekly
 * off days unless the leave type counts them (FR-ATT-019).
 */
export function leaveDays(
  from: string,
  to: string,
  weeklyOffDays: number[],
  countsWeeklyOff: boolean,
): string[] {
  const days: string[] = [];

  for (let date = from; date <= to; date = addDays(date, 1)) {
    if (countsWeeklyOff || !weeklyOffDays.includes(dayOfWeekOf(date))) {
      days.push(date);
    }
  }

  return days;
}

/*
 * "2026-10-14" → "2026-10-01".
 */
export function monthOf(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

/*
 * Groups days by month: { "2026-10-01": 3, "2026-11-01": 2 }.
 */
export function daysByMonth(days: string[]): Map<string, number> {
  const result = new Map<string, number>();

  for (const day of days) {
    const month = monthOf(day);
    result.set(month, (result.get(month) ?? 0) + 1);
  }

  return result;
}

/*
 * Someone else's request needs the HR permission on that branch.
 */
export function assertCanActForOthers(
  assignments: AuthorizationAssignment[],
  permission: string,
  branchId: string,
): void {
  if (!hasPermissionForBranch(assignments, permission, branchId)) {
    throw new ForbiddenException({
      code: 'NOT_ALLOWED_FOR_OTHERS',
      message: 'You can only request for yourself.',
    });
  }
}

export function assertNotOwn(
  actorEmployeeId: string | null,
  employeeId: string,
): void {
  if (actorEmployeeId && actorEmployeeId === employeeId) {
    throw new ForbiddenException({
      code: 'CANNOT_APPROVE_OWN_REQUEST',
      message: 'You cannot decide on your own request.',
    });
  }
}

export function invalidStatus(
  status: string,
  allowed: string[],
): ConflictException {
  return new ConflictException({
    code: 'INVALID_REQUEST_STATUS',
    message: `Not allowed while the request is ${status}.`,
    status,
    allowed_statuses: allowed,
  });
}
