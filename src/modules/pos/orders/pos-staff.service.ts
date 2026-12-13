import { Injectable } from '@nestjs/common';

import { AuthorizationContextService } from '../../../auth/authorization/authorization-context.service';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';

const APP = 'app';

/* B1: whoever can take orders in a branch counts as POS staff there */
const STAFF_PERMISSION = 'pos.order.create';

/* safety cap on how many users are checked one by one */
const MAX_CANDIDATES = 300;

export interface PosStaffMember {
  id: string;
  full_name: string;
  role_name: string;
  is_on_shift: boolean;
}

interface CandidateRow {
  id: string;
  full_name: string;
}

/*
 * B1: the people a cashier can pick for "transfer the order to…" and for
 * the tip owner. Active users who may take orders in the branch.
 */
@Injectable()
export class PosStaffService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly authorizationContext: AuthorizationContextService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private async candidates(branchId: string): Promise<CandidateRow[]> {
    const result = await this.db().raw<{ rows: CandidateRow[] }>(
      `SELECT DISTINCT u.id, u.full_name
         FROM ${APP}.sec_users u
         JOIN ${APP}.sec_user_scope_assignments usa ON usa.user_id = u.id
        WHERE u.status = 'active'
          AND usa.effective_from <= now()
          AND (usa.effective_to IS NULL OR usa.effective_to > now())
          AND (usa.scope_type = 'tenant' OR usa.branch_id = ?)
        ORDER BY u.full_name
        LIMIT ?`,
      [branchId, MAX_CANDIDATES],
    );

    return result.rows;
  }

  async list(branchId: string): Promise<PosStaffMember[]> {
    const onShift = await this.onShiftUserIds(branchId);
    const staff: PosStaffMember[] = [];

    for (const candidate of await this.candidates(branchId)) {
      const context = await this.authorizationContext.getContext(candidate.id);

      if (
        !hasPermissionForBranch(context.assignments, STAFF_PERMISSION, branchId)
      ) {
        continue;
      }

      const roleSource =
        context.assignments.find((assignment) =>
          assignment.permissions.some((p) => p.code === STAFF_PERMISSION),
        ) ?? context.assignments[0];

      staff.push({
        id: candidate.id,
        full_name: candidate.full_name,
        role_name: roleSource?.role_name ?? '',
        is_on_shift: onShift.has(candidate.id),
      });
    }

    /* on shift first, then by name */
    return staff.sort(
      (a, b) =>
        Number(b.is_on_shift) - Number(a.is_on_shift) ||
        a.full_name.localeCompare(b.full_name),
    );
  }

  /* is this user active and allowed to take orders in the branch */
  async isStaffOfBranch(userId: string, branchId: string): Promise<boolean> {
    const user = await this.db()('sec_users')
      .withSchema(APP)
      .where({ id: userId, status: 'active' })
      .select<{ id: string }[]>('id')
      .first();

    if (!user) {
      return false;
    }

    const context = await this.authorizationContext.getContext(userId);

    return hasPermissionForBranch(
      context.assignments,
      STAFF_PERMISSION,
      branchId,
    );
  }

  private async onShiftUserIds(branchId: string): Promise<Set<string>> {
    const result = await this.db().raw<{ rows: { user_id: string }[] }>(
      `SELECT opened_by AS user_id
         FROM ${APP}.ses_shifts
        WHERE branch_id = ? AND status = 'open'
       UNION
       SELECT cashier_user_id AS user_id
         FROM ${APP}.ses_cash_sessions
        WHERE branch_id = ? AND status = 'open'`,
      [branchId, branchId],
    );

    return new Set(result.rows.map((row) => row.user_id));
  }
}
