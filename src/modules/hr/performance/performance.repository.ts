import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  PerformanceReview,
  PerformanceReviewView,
  ReviewCriterion,
  ReviewScore,
  ReviewStatus,
} from './performance.types';

const S = 'app';

type Db = Knex | Knex.Transaction;

async function first<T>(query: Knex.QueryBuilder): Promise<T | undefined> {
  const row: unknown = await query.first();

  return row as T | undefined;
}

async function many<T>(query: Knex.QueryBuilder): Promise<T[]> {
  const rows: unknown = await query;

  return rows as T[];
}

@Injectable()
export class PerformanceRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  async findEmployeeIdByUser(userId: string): Promise<string | null> {
    const row = await first<{ employee_id: string | null }>(
      this.knex
        .from(`${S}.sec_users`)
        .select('employee_id')
        .where({ id: userId }),
    );

    return row?.employee_id ?? null;
  }

  findEmployee(
    id: string,
  ): Promise<{ id: string; branch_id: string } | undefined> {
    return first(
      this.knex
        .from(`${S}.hr_employees`)
        .select('id', 'branch_id')
        .where({ id }),
    );
  }

  /* ------------------------------ criteria ------------------------ */

  listCriteria(includeInactive: boolean): Promise<ReviewCriterion[]> {
    const query = this.knex
      .from(`${S}.hr_review_criteria`)
      .select('*')
      .orderBy([{ column: 'sort_order' }, { column: 'name' }]);

    if (!includeInactive) void query.where({ is_active: true });

    return many(query);
  }

  findCriterion(id: string): Promise<ReviewCriterion | undefined> {
    return first(
      this.knex.from(`${S}.hr_review_criteria`).select('*').where({ id }),
    );
  }

  async insertCriterion(data: Record<string, unknown>): Promise<string> {
    const [row] = await this.knex('hr_review_criteria')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  async updateCriterion(
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await this.knex('hr_review_criteria')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  /* ------------------------------ reviews ------------------------- */

  async insertReview(db: Db, data: Record<string, unknown>): Promise<string> {
    const [row] = await db('hr_performance_reviews')
      .withSchema(S)
      .insert(data)
      .returning<{ id: string }[]>('id');

    return row?.id ?? '';
  }

  findReview(db: Db, id: string): Promise<PerformanceReview | undefined> {
    const query = db
      .from(`${S}.hr_performance_reviews`)
      .select('*')
      .where({ id });

    if (db !== this.knex) void query.forUpdate();

    return first(query);
  }

  findView(id: string): Promise<PerformanceReviewView | undefined> {
    return first(this.viewQuery().where('r.id', id));
  }

  async updateReview(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('hr_performance_reviews')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: this.knex.fn.now() });
  }

  async replaceScores(
    db: Db,
    reviewId: string,
    rows: Record<string, unknown>[],
  ): Promise<void> {
    await db('hr_performance_review_scores')
      .withSchema(S)
      .where({ review_id: reviewId })
      .delete();

    if (rows.length > 0)
      await db('hr_performance_review_scores').withSchema(S).insert(rows);
  }

  listScores(db: Db, reviewId: string): Promise<ReviewScore[]> {
    return many(
      db
        .from(`${S}.hr_performance_review_scores`)
        .select('*')
        .where({ review_id: reviewId })
        .orderBy('criterion_name'),
    );
  }

  async listReviews(
    filters: {
      branch_id?: string;
      employee_id?: string;
      status?: ReviewStatus;
      statuses?: ReviewStatus[];
      limit: number;
      offset: number;
    },
    scope: DataScope | null,
  ): Promise<{ items: PerformanceReviewView[]; total: number }> {
    const apply = (query: Knex.QueryBuilder) => {
      if (filters.branch_id) void query.where('r.branch_id', filters.branch_id);
      if (filters.employee_id)
        void query.where('r.employee_id', filters.employee_id);
      if (filters.status) void query.where('r.status', filters.status);
      if (filters.statuses) void query.whereIn('r.status', filters.statuses);
      if (scope) applyBranchScope(query, 'r.branch_id', scope);
    };

    const itemsQuery = this.viewQuery()
      .orderBy('r.period_to', 'desc')
      .limit(filters.limit)
      .offset(filters.offset);
    apply(itemsQuery);

    const countQuery = this.knex
      .from(`${S}.hr_performance_reviews as r`)
      .count<{ count: string }[]>('r.id as count');
    apply(countQuery);

    const items = await many<PerformanceReviewView>(itemsQuery);
    const counted: unknown = await countQuery;

    return {
      items,
      total: Number((counted as { count: string }[])[0]?.count ?? 0),
    };
  }

  private viewQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.hr_performance_reviews as r`)
      .join(`${S}.hr_employees as e`, 'e.id', 'r.employee_id')
      .leftJoin(`${S}.sec_users as u`, 'u.id', 'r.reviewer_user_id')
      .select(
        'r.*',
        'e.employee_code',
        'e.full_name as employee_full_name',
        'u.full_name as reviewer_name',
      );
  }
}
