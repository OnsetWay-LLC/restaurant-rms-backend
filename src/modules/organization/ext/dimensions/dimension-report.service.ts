import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import { IsDateString, IsOptional, IsUUID } from 'class-validator';
import Decimal from 'decimal.js';

import { DatabaseService } from '../../../../database/database.service';
import { APP } from '../common/org.util';

/*
 * B39 (2026-12-08): profit and expense per analytical dimension value.
 *
 * Revenue = credit - debit of revenue accounts, expense = debit - credit of
 * expense accounts, on posted and reversed entries, year-close entries left
 * out (the same rules as the cost-centre report). A dimension value gets the
 * figures of the entities tagged with it (org_dimension_tags):
 *   - a tagged cost centre: the lines tagged with that cost centre;
 *   - a tagged branch: everything posted in the branch book, minus the cost
 *     centres of that branch that are tagged in the same dimension (so one
 *     amount is never counted under two values).
 * `direct_*` is the value itself, `total_*` adds the child values. Whatever
 * the tags do not cover is `untagged`, so totals = the P&L of the period.
 */

export class DimensionReportQueryDto {
  @IsUUID()
  dimension_id!: string;

  @IsDateString()
  from!: string;

  @IsDateString()
  to!: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

interface Amount {
  revenue: Decimal;
  expense: Decimal;
}

export interface DimensionReportValue {
  id: string;
  code: string;
  name_ar: string;
  name_en: string | null;
  parent_value_id: string | null;
  level: number;
  branches: { id: string; name: string }[];
  cost_centers: { id: string; code: string; name: string }[];
  direct_revenue: string;
  direct_expense: string;
  direct_net: string;
  total_revenue: string;
  total_expense: string;
  total_net: string;
}

export interface DimensionReport {
  dimension: { id: string; code: string; name_ar: string };
  from: string;
  to: string;
  branch_id: string | null;
  values: DimensionReportValue[];
  untagged: { revenue: string; expense: string; net: string };
  totals: { revenue: string; expense: string; net: string };
}

interface ValueRow {
  id: string;
  code: string;
  name_ar: string;
  name_en: string | null;
  parent_value_id: string | null;
  level: number;
}

interface TagRow {
  entity_type: string;
  entity_id: string;
  dimension_value_id: string;
}

interface AmountRow {
  book_branch_id: string;
  cost_center_id: string | null;
  revenue: string;
  expense: string;
}

interface CentreRow {
  id: string;
  branch_id: string | null;
  code: string;
  name_ar: string;
}

const zero = (): Amount => ({
  revenue: new Decimal(0),
  expense: new Decimal(0),
});
const fixed = (v: Decimal): string => v.toFixed(4);

@Injectable()
export class DimensionReportService {
  constructor(private readonly databaseService: DatabaseService) {}

  async report(query: DimensionReportQueryDto): Promise<DimensionReport> {
    if (query.from.slice(0, 10) > query.to.slice(0, 10)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_RANGE',
        message: 'from must be before to.',
      });
    }

    const knex = this.databaseService.getConnection();
    const dimension = await knex('org_dimensions')
      .withSchema(APP)
      .where({ id: query.dimension_id })
      .select<{ id: string; code: string; name_ar: string }[]>(
        'id',
        'code',
        'name_ar',
      )
      .first();

    if (!dimension) {
      throw new UnprocessableEntityException({
        code: 'DIMENSION_NOT_FOUND',
        message: 'The dimension was not found.',
      });
    }

    const values = await knex('org_dimension_values')
      .withSchema(APP)
      .where({ dimension_id: dimension.id })
      .select<ValueRow[]>(
        'id',
        'code',
        'name_ar',
        'name_en',
        'parent_value_id',
        'level',
      )
      .orderBy(['level', 'code']);
    const tags = await knex('org_dimension_tags')
      .withSchema(APP)
      .where({ dimension_id: dimension.id })
      .select<TagRow[]>('entity_type', 'entity_id', 'dimension_value_id');
    const branchId = query.branch_id ?? null;
    const sql: { rows: AmountRow[] } = await knex.raw(
      `SELECT a.book_branch_id, d.cost_center_id,
              SUM(CASE WHEN a.account_type = 'revenue' THEN l.credit - l.debit ELSE 0 END)::text AS revenue,
              SUM(CASE WHEN a.account_type = 'expense' THEN l.debit - l.credit ELSE 0 END)::text AS expense
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
         JOIN ${APP}.acc_accounts a ON a.id = l.account_id
         LEFT JOIN ${APP}.acc_line_dimensions d ON d.line_id = l.id
        WHERE e.status IN ('posted', 'reversed')
          AND e.entry_type <> 'closing'
          AND e.entry_date BETWEEN ?::date AND ?::date
          AND a.account_type IN ('revenue', 'expense')
          AND (?::uuid IS NULL OR a.book_branch_id = ?::uuid)
        GROUP BY a.book_branch_id, d.cost_center_id`,
      [query.from.slice(0, 10), query.to.slice(0, 10), branchId, branchId],
    );
    const centres = await knex('acc_cost_centers')
      .withSchema(APP)
      .select<CentreRow[]>('id', 'branch_id', 'code', 'name_ar');
    const branches = await knex('branches')
      .withSchema(APP)
      .select<{ id: string; name: string }[]>('id', 'name');
    const branchName = new Map(branches.map((b) => [b.id, b.name]));
    const centreById = new Map(centres.map((c) => [c.id, c]));
    const centreAmount = new Map<string, Amount>();
    const branchAmount = new Map<string, Amount>();
    const grand = zero();

    for (const row of sql.rows) {
      const revenue = new Decimal(row.revenue);
      const expense = new Decimal(row.expense);

      grand.revenue = grand.revenue.plus(revenue);
      grand.expense = grand.expense.plus(expense);

      const b = branchAmount.get(row.book_branch_id) ?? zero();

      b.revenue = b.revenue.plus(revenue);
      b.expense = b.expense.plus(expense);
      branchAmount.set(row.book_branch_id, b);

      if (row.cost_center_id) {
        const c = centreAmount.get(row.cost_center_id) ?? zero();

        c.revenue = c.revenue.plus(revenue);
        c.expense = c.expense.plus(expense);
        centreAmount.set(row.cost_center_id, c);
      }
    }

    const isCentre = (t: TagRow): boolean =>
      t.entity_type === 'cost_center' || t.entity_type === 'cost-center';
    const taggedCentres = new Set(
      tags.filter(isCentre).map((t) => t.entity_id),
    );
    const direct = new Map<string, Amount>(values.map((v) => [v.id, zero()]));
    const brOf = new Map<string, { id: string; name: string }[]>();
    const ccOf = new Map<
      string,
      { id: string; code: string; name: string }[]
    >();

    for (const tag of tags) {
      const target = direct.get(tag.dimension_value_id);

      if (!target) continue;

      if (isCentre(tag)) {
        const centre = centreById.get(tag.entity_id);

        if (!centre) continue;
        if (branchId && centre.branch_id !== branchId) continue;

        const amount = centreAmount.get(centre.id);

        if (amount) {
          target.revenue = target.revenue.plus(amount.revenue);
          target.expense = target.expense.plus(amount.expense);
        }

        ccOf.set(tag.dimension_value_id, [
          ...(ccOf.get(tag.dimension_value_id) ?? []),
          { id: centre.id, code: centre.code, name: centre.name_ar },
        ]);
      } else if (tag.entity_type === 'branch') {
        if (branchId && tag.entity_id !== branchId) continue;

        const own = branchAmount.get(tag.entity_id) ?? zero();
        let revenue = own.revenue;
        let expense = own.expense;

        for (const centre of centres) {
          if (centre.branch_id !== tag.entity_id) continue;
          if (!taggedCentres.has(centre.id)) continue;

          const part = centreAmount.get(centre.id);

          if (part) {
            revenue = revenue.minus(part.revenue);
            expense = expense.minus(part.expense);
          }
        }

        target.revenue = target.revenue.plus(revenue);
        target.expense = target.expense.plus(expense);
        brOf.set(tag.dimension_value_id, [
          ...(brOf.get(tag.dimension_value_id) ?? []),
          {
            id: tag.entity_id,
            name: branchName.get(tag.entity_id) ?? tag.entity_id,
          },
        ]);
      }
    }

    const childrenOf = new Map<string, string[]>();

    for (const v of values) {
      if (v.parent_value_id) {
        childrenOf.set(v.parent_value_id, [
          ...(childrenOf.get(v.parent_value_id) ?? []),
          v.id,
        ]);
      }
    }

    const totalOf = (id: string, seen: Set<string>): Amount => {
      const sum = zero();

      if (seen.has(id)) return sum;

      seen.add(id);

      const own = direct.get(id) ?? zero();

      sum.revenue = own.revenue;
      sum.expense = own.expense;

      for (const child of childrenOf.get(id) ?? []) {
        const part = totalOf(child, seen);

        sum.revenue = sum.revenue.plus(part.revenue);
        sum.expense = sum.expense.plus(part.expense);
      }

      return sum;
    };
    const covered = zero();

    for (const amount of direct.values()) {
      covered.revenue = covered.revenue.plus(amount.revenue);
      covered.expense = covered.expense.plus(amount.expense);
    }

    const untagged = {
      revenue: grand.revenue.minus(covered.revenue),
      expense: grand.expense.minus(covered.expense),
    };

    return {
      dimension,
      from: query.from.slice(0, 10),
      to: query.to.slice(0, 10),
      branch_id: branchId,
      values: values.map((v) => {
        const own = direct.get(v.id) ?? zero();
        const total = totalOf(v.id, new Set<string>());

        return {
          id: v.id,
          code: v.code,
          name_ar: v.name_ar,
          name_en: v.name_en,
          parent_value_id: v.parent_value_id,
          level: v.level,
          branches: brOf.get(v.id) ?? [],
          cost_centers: ccOf.get(v.id) ?? [],
          direct_revenue: fixed(own.revenue),
          direct_expense: fixed(own.expense),
          direct_net: fixed(own.revenue.minus(own.expense)),
          total_revenue: fixed(total.revenue),
          total_expense: fixed(total.expense),
          total_net: fixed(total.revenue.minus(total.expense)),
        };
      }),
      untagged: {
        revenue: fixed(untagged.revenue),
        expense: fixed(untagged.expense),
        net: fixed(untagged.revenue.minus(untagged.expense)),
      },
      totals: {
        revenue: fixed(grand.revenue),
        expense: fixed(grand.expense),
        net: fixed(grand.revenue.minus(grand.expense)),
      },
    };
  }
}
