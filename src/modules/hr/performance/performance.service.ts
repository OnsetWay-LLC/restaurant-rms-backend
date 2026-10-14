import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CreateCriterionDto, UpdateCriterionDto } from './dto/criterion.dto';
import {
  CreateReviewDto,
  ListReviewsQueryDto,
  ReviewScoreDto,
  UpdateReviewDto,
} from './dto/review.dto';

import { NotificationsService } from '../../notifications/notifications.service';

import { PerformanceRepository } from './performance.repository';
import type {
  PerformanceReview,
  PerformanceReviewDetail,
  PerformanceReviewView,
  ReviewCriterion,
} from './performance.types';

/*
 * Performance reviews (project decision 2026-10-07):
 * HR defines weighted criteria; the manager scores each one 1–5
 * (draft → submitted); the employee reads it and acknowledges with an
 * optional comment. overall_score = weighted average.
 * BR-HRM-24: reviews never change any payroll calculation.
 */
@Injectable()
export class PerformanceService {
  constructor(
    private readonly repository: PerformanceRepository,
    private readonly notifications: NotificationsService,
  ) {}

  /* ------------------------------ criteria ------------------------ */

  listCriteria(includeInactive: boolean): Promise<ReviewCriterion[]> {
    return this.repository.listCriteria(includeInactive);
  }

  async createCriterion(
    dto: CreateCriterionDto,
    actorUserId: string,
  ): Promise<ReviewCriterion> {
    const id = await this.repository.insertCriterion({
      name: dto.name.trim(),
      description: dto.description?.trim() || null,
      weight: dto.weight ?? 1,
      sort_order: dto.sort_order ?? 0,
      created_by: actorUserId,
    });

    return (await this.repository.findCriterion(id)) as ReviewCriterion;
  }

  async updateCriterion(
    id: string,
    dto: UpdateCriterionDto,
  ): Promise<ReviewCriterion> {
    if (!(await this.repository.findCriterion(id))) {
      throw new NotFoundException({
        code: 'CRITERION_NOT_FOUND',
        message: 'Review criterion was not found.',
      });
    }

    const data: Record<string, unknown> = {};

    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.description !== undefined)
      data.description = dto.description.trim() || null;
    if (dto.weight !== undefined) data.weight = dto.weight;
    if (dto.is_active !== undefined) data.is_active = dto.is_active;
    if (dto.sort_order !== undefined) data.sort_order = dto.sort_order;

    if (Object.keys(data).length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    await this.repository.updateCriterion(id, data);

    return (await this.repository.findCriterion(id)) as ReviewCriterion;
  }

  /* ------------------------------ reviews ------------------------- */

  async create(
    dto: CreateReviewDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PerformanceReviewDetail> {
    const employee = await this.repository.findEmployee(dto.employee_id);

    if (!employee) {
      throw new NotFoundException({
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee was not found.',
      });
    }

    assertBranchInScope(scope, employee.branch_id);
    await this.assertNotSelf(actorUserId, employee.id);
    this.assertPeriod(dto.period_from, dto.period_to);

    const id = await this.repository.knex.transaction(async (trx) => {
      const reviewId = await this.repository.insertReview(trx, {
        employee_id: employee.id,
        branch_id: employee.branch_id,
        period_from: dto.period_from,
        period_to: dto.period_to,
        strengths: dto.strengths?.trim() || null,
        improvements: dto.improvements?.trim() || null,
        reviewer_comment: dto.reviewer_comment?.trim() || null,
        reviewer_user_id: actorUserId,
      });

      if (dto.scores) await this.saveScores(trx, reviewId, dto.scores);

      return reviewId;
    });

    return this.getDetail(id, scope);
  }

  async update(
    id: string,
    dto: UpdateReviewDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PerformanceReviewDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const review = await this.lockDraft(trx, id, actorUserId, scope);

      const from = dto.period_from ?? review.period_from;
      const to = dto.period_to ?? review.period_to;

      this.assertPeriod(from, to);

      const data: Record<string, unknown> = {
        period_from: from,
        period_to: to,
      };

      if (dto.strengths !== undefined)
        data.strengths = dto.strengths.trim() || null;
      if (dto.improvements !== undefined)
        data.improvements = dto.improvements.trim() || null;
      if (dto.reviewer_comment !== undefined)
        data.reviewer_comment = dto.reviewer_comment.trim() || null;

      await this.repository.updateReview(trx, id, data);

      if (dto.scores) await this.saveScores(trx, id, dto.scores);
    });

    return this.getDetail(id, scope);
  }

  /*
   * Every active criterion must be scored.
   */
  async submit(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PerformanceReviewDetail> {
    await this.repository.knex.transaction(async (trx) => {
      const review = await this.lockDraft(trx, id, actorUserId, scope);

      const scores = await this.repository.listScores(trx, id);
      const scored = new Set(scores.map((score) => score.criterion_id));
      const missing = (await this.repository.listCriteria(false)).filter(
        (criterion) => !scored.has(criterion.id),
      );

      if (scores.length === 0 || missing.length > 0) {
        throw new UnprocessableEntityException({
          code: 'MISSING_SCORES',
          message: 'Score every active criterion before submitting.',
          missing: missing.map((criterion) => ({
            id: criterion.id,
            name: criterion.name,
          })),
        });
      }

      await this.repository.updateReview(trx, id, {
        status: 'submitted',
        submitted_at: new Date(),
      });

      const employee = await this.notifications.employeeInfo(
        trx,
        review.employee_id,
      );

      await this.notifications.notify(trx, {
        type: 'performance.review_received',
        params: {
          period_from: review.period_from,
          period_to: review.period_to,
          reviewer_name: await this.notifications.userName(trx, actorUserId),
        },
        entity: {
          kind: 'performance_review',
          id,
          label: `${review.period_from} - ${review.period_to}`,
        },
        branchId: review.branch_id,
        actorUserId,
        recipients: { userIds: [employee?.user_id] },
        dedupeKey: `performance.review_received:${id}`,
      });
    });

    return this.getDetail(id, scope);
  }

  async list(
    query: ListReviewsQueryDto,
    scope: DataScope,
  ): Promise<{
    items: PerformanceReviewView[];
    total: number;
    page: number;
    limit: number;
  }> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.repository.listReviews(
      {
        branch_id: query.branch_id,
        employee_id: query.employee_id,
        status: query.status,
        limit,
        offset: (page - 1) * limit,
      },
      scope,
    );

    return { items, total, page, limit };
  }

  async getDetail(
    id: string,
    scope: DataScope,
  ): Promise<PerformanceReviewDetail> {
    const view = await this.getView(id);

    assertBranchInScope(scope, view.branch_id);

    return {
      ...view,
      scores: await this.repository.listScores(this.repository.knex, id),
    };
  }

  /* ------------------------------ employee ------------------------ */

  async listMine(userId: string): Promise<PerformanceReviewDetail[]> {
    const employeeId = await this.requireOwnEmployee(userId);
    const { items } = await this.repository.listReviews(
      {
        employee_id: employeeId,
        statuses: ['submitted', 'acknowledged'],
        limit: 100,
        offset: 0,
      },
      null,
    );
    const result: PerformanceReviewDetail[] = [];

    for (const item of items) {
      result.push({
        ...item,
        scores: await this.repository.listScores(this.repository.knex, item.id),
      });
    }

    return result;
  }

  async acknowledge(
    id: string,
    comment: string | undefined,
    userId: string,
  ): Promise<PerformanceReviewDetail> {
    const employeeId = await this.requireOwnEmployee(userId);

    await this.repository.knex.transaction(async (trx) => {
      const review = await this.repository.findReview(trx, id);

      if (!review || review.employee_id !== employeeId) {
        throw new NotFoundException({
          code: 'REVIEW_NOT_FOUND',
          message: 'Performance review was not found.',
        });
      }

      if (review.status !== 'submitted') {
        throw new ConflictException({
          code: 'INVALID_REVIEW_STATUS',
          message: `Not allowed while the review is ${review.status}.`,
          status: review.status,
        });
      }

      await this.repository.updateReview(trx, id, {
        status: 'acknowledged',
        acknowledged_at: new Date(),
        employee_comment: comment?.trim() || null,
      });

      const entity = {
        kind: 'performance_review',
        id,
        label: `${review.period_from} - ${review.period_to}`,
      };
      const employee = await this.notifications.employeeInfo(
        trx,
        review.employee_id,
      );

      await this.notifications.resolve(trx, entity);
      await this.notifications.notify(trx, {
        type: 'performance.acknowledged',
        params: {
          employee_name: employee?.name ?? null,
          has_comment: Boolean(comment?.trim()),
        },
        entity,
        branchId: review.branch_id,
        actorUserId: userId,
        recipients: { userIds: [review.reviewer_user_id] },
        dedupeKey: `performance.acknowledged:${id}`,
      });
    });

    const view = await this.getView(id);

    return {
      ...view,
      scores: await this.repository.listScores(this.repository.knex, id),
    };
  }

  /* ------------------------------ helpers ------------------------- */

  private async saveScores(
    trx: Knex.Transaction,
    reviewId: string,
    scores: ReviewScoreDto[],
  ): Promise<void> {
    const ids = new Set<string>();
    const criteria = new Map(
      (await this.repository.listCriteria(false)).map((criterion) => [
        criterion.id,
        criterion,
      ]),
    );
    const rows: Record<string, unknown>[] = [];
    let weighted = new Decimal(0);
    let weights = new Decimal(0);

    for (const item of scores) {
      const criterion = criteria.get(item.criterion_id);

      if (!criterion) {
        throw new UnprocessableEntityException({
          code: 'INVALID_CRITERION',
          message: 'A criterion was not found or is not active.',
          criterion_id: item.criterion_id,
        });
      }

      if (ids.has(item.criterion_id)) {
        throw new UnprocessableEntityException({
          code: 'DUPLICATE_CRITERION',
          message: 'A criterion is scored twice.',
          criterion_id: item.criterion_id,
        });
      }

      ids.add(item.criterion_id);
      weighted = weighted.plus(new Decimal(criterion.weight).times(item.score));
      weights = weights.plus(criterion.weight);
      rows.push({
        review_id: reviewId,
        criterion_id: criterion.id,
        criterion_name: criterion.name,
        weight: criterion.weight,
        score: item.score,
        comment: item.comment?.trim() || null,
      });
    }

    await this.repository.replaceScores(trx, reviewId, rows);
    await this.repository.updateReview(trx, reviewId, {
      overall_score: weights.isZero()
        ? null
        : weighted.dividedBy(weights).toDecimalPlaces(2).toFixed(2),
    });
  }

  private async lockDraft(
    trx: Knex.Transaction,
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PerformanceReview> {
    const review = await this.repository.findReview(trx, id);

    if (!review) {
      throw new NotFoundException({
        code: 'REVIEW_NOT_FOUND',
        message: 'Performance review was not found.',
      });
    }

    assertBranchInScope(scope, review.branch_id);

    if (review.reviewer_user_id !== actorUserId) {
      throw new ForbiddenException({
        code: 'NOT_THE_REVIEWER',
        message: 'Only the reviewer can change this review.',
      });
    }

    if (review.status !== 'draft') {
      throw new ConflictException({
        code: 'INVALID_REVIEW_STATUS',
        message: `Not allowed while the review is ${review.status}.`,
        status: review.status,
      });
    }

    return review;
  }

  private assertPeriod(from: string, to: string): void {
    if (to < from) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE_RANGE',
        message: 'period_to is before period_from.',
      });
    }
  }

  private async assertNotSelf(
    actorUserId: string,
    employeeId: string,
  ): Promise<void> {
    if (
      (await this.repository.findEmployeeIdByUser(actorUserId)) === employeeId
    ) {
      throw new ForbiddenException({
        code: 'CANNOT_REVIEW_SELF',
        message: 'You cannot review yourself.',
      });
    }
  }

  private async requireOwnEmployee(userId: string): Promise<string> {
    const employeeId = await this.repository.findEmployeeIdByUser(userId);

    if (!employeeId) {
      throw new ForbiddenException({
        code: 'NOT_LINKED_TO_EMPLOYEE',
        message: 'Your user is not linked to an employee file.',
      });
    }

    return employeeId;
  }

  private async getView(id: string): Promise<PerformanceReviewView> {
    const view = await this.repository.findView(id);

    if (!view) {
      throw new NotFoundException({
        code: 'REVIEW_NOT_FOUND',
        message: 'Performance review was not found.',
      });
    }

    return view;
  }
}
