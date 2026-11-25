import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import type {
  CreateExceptionRequestDto,
  DecideExceptionDto,
} from './dto/promotion.dto';
import { PromotionsAdminService } from './promotions-admin.service';
import {
  APP,
  conflict,
  forbidden,
  notFound,
  unprocessable,
} from './promotions.common';

export interface ExceptionRow {
  id: string;
  branch_id: string;
  promotion_id: string | null;
  request_type:
    'extend_window' | 'extra_local_discount' | 'new_local_promotion';
  requested_value_json: Record<string, unknown>;
  reason: string;
  status: string;
  requested_by: string;
  resulting_promotion_id: string | null;
  created_at: Date;
}

/*
 * FR-PRM-021 — a branch cannot change a promotion; it asks head office.
 * Approving an extend_window request opens a new draft version with the
 * longer period (which still goes through the normal approval).
 */
@Injectable()
export class PromotionExceptionsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly admin: PromotionsAdminService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async create(
    dto: CreateExceptionRequestDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    if (!scope.all_branches && !scope.branch_ids.includes(dto.branch_id)) {
      throw forbidden(
        'PRM_BRANCH_OUT_OF_SCOPE',
        'You can only send requests for your own branch.',
      );
    }

    if (dto.request_type === 'extend_window') {
      const valid = typeof dto.requested_value_json.valid_to === 'string';

      if (!dto.promotion_id || !valid) {
        throw unprocessable(
          'PRM_EXCEPTION_INVALID',
          'extend_window needs promotion_id and requested_value_json.valid_to.',
        );
      }
    }

    const open = await this.db()('prm_exception_requests')
      .withSchema(APP)
      .where({
        branch_id: dto.branch_id,
        request_type: dto.request_type,
        status: 'pending_review',
      })
      .where((b) => {
        if (dto.promotion_id) void b.where({ promotion_id: dto.promotion_id });
        else void b.whereNull('promotion_id');
      })
      .select<{ id: string }[]>('id')
      .first();

    if (open) {
      throw conflict(
        'PRM_EXCEPTION_DUPLICATE',
        'A similar request is already waiting for review.',
      );
    }

    const [row] = await this.db()('prm_exception_requests')
      .withSchema(APP)
      .insert({
        branch_id: dto.branch_id,
        promotion_id: dto.promotion_id ?? null,
        request_type: dto.request_type,
        requested_value_json: JSON.stringify(dto.requested_value_json),
        reason: dto.reason,
        requested_by: user.claims.sub,
      })
      .returning<ExceptionRow[]>('*');

    return row;
  }

  async list(status: string | undefined, scope: DataScope) {
    const q = this.db()('prm_exception_requests')
      .withSchema(APP)
      .orderBy('created_at', 'desc')
      .limit(200);

    if (status) q.where({ status });
    if (!scope.all_branches) q.whereIn('branch_id', scope.branch_ids);

    const items = await q.select<ExceptionRow[]>('*');

    return { items };
  }

  async decide(
    id: string,
    approve: boolean,
    dto: DecideExceptionDto,
    user: AuthenticatedUserContext,
  ) {
    const userId = user.claims.sub;

    return this.db().transaction(async (trx) => {
      const row = await trx('prm_exception_requests')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .select<ExceptionRow[]>('*')
        .first();

      if (!row)
        throw notFound('PRM_EXCEPTION_NOT_FOUND', 'Request was not found.');

      if (row.status !== 'pending_review') {
        throw conflict(
          'PRM_EXCEPTION_DECIDED',
          'This request was already decided.',
        );
      }

      if (row.requested_by === userId) {
        throw forbidden(
          'PRM_SELF_APPROVAL',
          'You cannot decide your own request.',
        );
      }

      let resulting: string | null = null;

      if (approve && row.request_type === 'extend_window' && row.promotion_id) {
        const clone = await this.admin.cloneAsDraft(
          trx,
          row.promotion_id,
          userId,
        );

        await trx('prm_promotions')
          .withSchema(APP)
          .where({ id: clone.id })
          .update({ valid_to: String(row.requested_value_json.valid_to) });
        resulting = clone.id;
      }

      await trx('prm_exception_requests')
        .withSchema(APP)
        .where({ id })
        .update({
          status: approve ? 'approved' : 'rejected',
          decided_by: userId,
          decided_at: trx.fn.now(),
          decision_comment: dto.comment ?? dto.reason ?? null,
          resulting_promotion_id: resulting,
        });
      await this.admin.audit(
        trx,
        row.promotion_id,
        'exception',
        approve ? 'exception_approved' : 'exception_rejected',
        null,
        { request_id: id, type: row.request_type },
        userId,
      );

      return {
        id,
        status: approve ? 'approved' : 'rejected',
        resulting_promotion_id: resulting,
      };
    });
  }
}
