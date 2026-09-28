import { ForbiddenException, HttpStatus } from '@nestjs/common';
import type { Knex } from 'knex';

/*
 * FR-SEC-004 / FR-SEC-023 — data scope of the current request.
 *
 * Resolved by PermissionGuard for routes using
 * @RequirePermission(code, { scope: 'any' }).
 *
 * - all_branches = true  → the permission is granted at tenant scope:
 *   every branch is visible, plus records without a branch
 *   (e.g. the parent warehouse), except excluded_branch_ids
 *   (branches where the permission is explicitly denied).
 * - all_branches = false → only branch_ids are visible
 *   (union of the user's branch-scoped assignments).
 */
export interface DataScope {
  all_branches: boolean;
  branch_ids: string[];
  excluded_branch_ids: string[];
}

export function isBranchInScope(
  scope: DataScope,
  branchId: string | null,
): boolean {
  /*
   * Records that belong to no branch are tenant-level records.
   */
  if (branchId === null) {
    return scope.all_branches;
  }

  if (scope.all_branches) {
    return !scope.excluded_branch_ids.includes(branchId);
  }

  return scope.branch_ids.includes(branchId);
}

/*
 * FR-SEC-023 — 403 SCOPE_OUT_OF_BOUNDS.
 */
export function assertBranchInScope(
  scope: DataScope,
  branchId: string | null,
): void {
  if (!isBranchInScope(scope, branchId)) {
    throw new ForbiddenException({
      statusCode: HttpStatus.FORBIDDEN,
      code: 'SCOPE_OUT_OF_BOUNDS',
      message: 'This resource is outside your branch scope.',
    });
  }
}

/*
 * FR-SEC-004 — WHERE branch_id = ANY(...) on list queries.
 */
export function applyBranchScope(
  query: Knex.QueryBuilder,
  column: string,
  scope: DataScope,
): void {
  if (scope.all_branches) {
    if (scope.excluded_branch_ids.length > 0) {
      const excluded = scope.excluded_branch_ids;

      query.where((builder) => {
        void builder.whereNull(column).orWhereNotIn(column, excluded);
      });
    }

    return;
  }

  query.whereIn(column, scope.branch_ids);
}
