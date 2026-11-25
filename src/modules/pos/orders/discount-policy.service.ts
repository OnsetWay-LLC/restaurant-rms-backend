import { Injectable } from '@nestjs/common';

import type { AuthorizationAssignment } from '../../../auth/authorization/authorization.types';
import { DatabaseService } from '../../../database/database.service';

import type { SetDiscountPolicyDto } from './dto/discount.dto';

const APP = 'app';

/* B2 / B3 defaults while a branch has no policy row. null = unlimited. */
const DEFAULTS: Record<
  string,
  { max_discount_percent: number | null; comp_daily_limit: number | null }
> = {
  OWNER: { max_discount_percent: null, comp_daily_limit: null },
  SYSTEM_ADMIN: { max_discount_percent: null, comp_daily_limit: null },
  GENERAL_MANAGER: { max_discount_percent: null, comp_daily_limit: null },
  BRANCH_MANAGER: { max_discount_percent: 25, comp_daily_limit: 20 },
  SHIFT_SUPERVISOR: { max_discount_percent: 10, comp_daily_limit: 15 },
  WAITER: { max_discount_percent: 10, comp_daily_limit: 0 },
  CASHIER: { max_discount_percent: 0, comp_daily_limit: 0 },
};

export interface PolicyRow {
  id: string;
  branch_id: string | null;
  role_code: string;
  max_discount_percent: string | null;
  comp_daily_limit: string | null;
  updated_at: Date;
}

export interface EffectiveLimits {
  /* null = unlimited */
  max_discount_percent: number | null;
  comp_daily_limit: number | null;
}

/* Who may give how much: caps per role, per branch with a global fallback. */
@Injectable()
export class DiscountPolicyService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  roleCodesAt(
    assignments: AuthorizationAssignment[],
    branchId: string,
  ): string[] {
    return [
      ...new Set(
        assignments
          .filter(
            (a) =>
              a.scope_type === 'tenant' ||
              (a.scope_type === 'branch' && a.branch_id === branchId),
          )
          .map((a) => a.role_code),
      ),
    ];
  }

  async effective(
    assignments: AuthorizationAssignment[],
    branchId: string,
  ): Promise<EffectiveLimits> {
    const roles = this.roleCodesAt(assignments, branchId);
    const rows = roles.length
      ? await this.db()('pos_discount_policy')
          .withSchema(APP)
          .whereIn('role_code', roles)
          .andWhere((w) => {
            void w.whereNull('branch_id').orWhere('branch_id', branchId);
          })
          .select<PolicyRow[]>('*')
      : [];

    let percent: number | null = 0;
    let comp: number | null = 0;

    for (const role of roles) {
      const row =
        rows.find((r) => r.role_code === role && r.branch_id === branchId) ??
        rows.find((r) => r.role_code === role && r.branch_id === null);
      const limits = row
        ? {
            max_discount_percent:
              row.max_discount_percent === null
                ? null
                : Number(row.max_discount_percent),
            comp_daily_limit:
              row.comp_daily_limit === null
                ? null
                : Number(row.comp_daily_limit),
          }
        : (DEFAULTS[role] ?? { max_discount_percent: 0, comp_daily_limit: 0 });

      percent =
        percent === null || limits.max_discount_percent === null
          ? null
          : Math.max(percent, limits.max_discount_percent);
      comp =
        comp === null || limits.comp_daily_limit === null
          ? null
          : Math.max(comp, limits.comp_daily_limit);
    }

    return { max_discount_percent: percent, comp_daily_limit: comp };
  }

  async list(branchId?: string) {
    const rows = await this.db()('pos_discount_policy')
      .withSchema(APP)
      .modify((q) => {
        if (branchId) {
          void q.where((w) => {
            void w.whereNull('branch_id').orWhere('branch_id', branchId);
          });
        }
      })
      .orderBy(['role_code'])
      .select<PolicyRow[]>('*');

    return {
      defaults: Object.entries(DEFAULTS).map(([role_code, v]) => ({
        role_code,
        ...v,
      })),
      note: 'Roles not listed have 0% and no comp. A row overrides the default.',
      items: rows,
    };
  }

  async set(dto: SetDiscountPolicyDto, userId: string) {
    const branchId = dto.branch_id ?? null;
    const existing = await this.db()('pos_discount_policy')
      .withSchema(APP)
      .where({ role_code: dto.role_code })
      .andWhere((w) => {
        if (branchId) void w.where('branch_id', branchId);
        else void w.whereNull('branch_id');
      })
      .select<{ id: string }[]>('id')
      .first();
    const values = {
      max_discount_percent: dto.max_discount_percent ?? null,
      comp_daily_limit: dto.comp_daily_limit ?? null,
      updated_by: userId,
      updated_at: new Date(),
    };

    if (existing) {
      const [row] = await this.db()('pos_discount_policy')
        .withSchema(APP)
        .where({ id: existing.id })
        .update(values)
        .returning<PolicyRow[]>('*');

      return row;
    }

    const [row] = await this.db()('pos_discount_policy')
      .withSchema(APP)
      .insert({ branch_id: branchId, role_code: dto.role_code, ...values })
      .returning<PolicyRow[]>('*');

    return row;
  }
}
