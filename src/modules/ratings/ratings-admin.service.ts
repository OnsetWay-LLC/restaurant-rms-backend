import { HttpStatus, Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../auth/authorization/permission-check';
import { DatabaseService } from '../../database/database.service';

import type {
  ListRatingsQueryDto,
  ModerateDto,
  ReplyDto,
  StaffRatingDto,
} from './dto/ratings.dto';
import { RatingAlertsService } from './ratings-alerts.service';
import { RatingSubmitService } from './ratings-submit.service';
import { APP, RATEABLE_ORDER_STATUSES, rtgError } from './ratings.constants';
import type { ItemRatingRow, RatingRow, SubmitResult } from './ratings.types';

interface ListRow extends RatingRow {
  order_no: number | null;
  branch_name: string;
  waiter_name: string | null;
}

/* a rating as the staff sees it: the waiter only with rtg.rating.view_staff, contact data only with rtg.rating.respond */
export type RatingView = Omit<
  ListRow,
  'ip_address' | 'device_fingerprint' | 'waiter_user_id' | 'waiter_name'
> & {
  waiter_user_id: string | null;
  waiter_name: string | null;
  waiter_hidden: boolean;
};

const HIDDEN = '—';

/*
 * FR-RTG-009/010 + moderation (FR-RTG-011): list / detail with privacy rules,
 * one reply per rating, publish / hide / flag / remove with the state rules
 * of the SRS (a hidden rating does not reopen the order for a new rating
 * because the unique key is on the order, not on the status).
 */
@Injectable()
export class RatingAdminService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly submitter: RatingSubmitService,
    private readonly alerts: RatingAlertsService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private can(
    user: AuthenticatedUserContext,
    code: string,
    branchId: string | null,
  ) {
    return hasPermissionForBranch(
      user.authorization.assignments,
      code,
      branchId,
    );
  }

  /* ---------- list / detail ---------- */

  private base(
    query: ListRatingsQueryDto,
    scope: DataScope,
  ): Knex.QueryBuilder {
    const q = this.db()('rtg_ratings as r')
      .withSchema(APP)
      .leftJoin('pos_orders as o', 'o.id', 'r.order_id')
      .join('branches as b', 'b.id', 'r.branch_id')
      .leftJoin('sec_users as u', 'u.id', 'r.waiter_user_id');

    applyBranchScope(q, 'r.branch_id', scope);

    if (query.branch_id) void q.where('r.branch_id', query.branch_id);
    if (query.from) void q.where('r.server_received_at', '>=', query.from);
    if (query.to) void q.where('r.server_received_at', '<=', query.to);
    if (query.status) void q.where('r.status', query.status);
    else void q.whereNot('r.status', 'removed_soft');

    if (query.min_rating)
      void q.where('r.overall_rating', '>=', query.min_rating);
    if (query.max_rating)
      void q.where('r.overall_rating', '<=', query.max_rating);
    if (query.channel) void q.where('r.source_channel', query.channel);
    if (query.waiter_id) void q.where('r.waiter_user_id', query.waiter_id);
    if (query.order_id) void q.where('r.order_id', query.order_id);

    if (query.item_id) {
      void q.whereExists(
        this.db()('rtg_item_ratings as i')
          .withSchema(APP)
          .whereRaw('i.rating_id = r.id')
          .where('i.item_id', query.item_id)
          .select(this.db().raw('1')),
      );
    }

    if (query.unanswered) {
      void q.whereNull('r.responded_at').where('r.status', 'published');
    }

    return q;
  }

  async list(
    query: ListRatingsQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    if (
      query.waiter_id &&
      !this.can(user, 'rtg.rating.view_staff', query.branch_id ?? null)
    ) {
      throw rtgError(
        HttpStatus.FORBIDDEN,
        'PERMISSION_DENIED',
        'Filtering by employee needs rtg.rating.view_staff.',
      );
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const counted = await this.base(query, scope).count<{ count: string }[]>({
      count: 'r.id',
    });
    const rows = await this.base(query, scope)
      .orderBy('r.server_received_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit)
      .select<ListRow[]>(
        'r.*',
        'o.daily_no as order_no',
        'b.name as branch_name',
        'u.full_name as waiter_name',
      );

    return {
      items: rows.map((r) => this.view(r, user)),
      total: Number(counted[0]?.count ?? 0),
      page,
      limit,
    };
  }

  private view(row: ListRow, user: AuthenticatedUserContext): RatingView {
    const { ip_address: _ip, device_fingerprint: _fp, ...rest } = row;
    const staff = this.can(user, 'rtg.rating.view_staff', row.branch_id);
    const contact = this.can(user, 'rtg.rating.respond', row.branch_id);

    void _ip;
    void _fp;

    return {
      ...rest,
      waiter_user_id: staff ? row.waiter_user_id : null,
      waiter_name: staff ? row.waiter_name : row.waiter_user_id ? HIDDEN : null,
      waiter_hidden: !staff && row.waiter_user_id !== null,
      customer_phone: contact ? row.customer_phone : null,
      customer_email: contact ? row.customer_email : null,
    };
  }

  async detail(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    const row = await this.db()('rtg_ratings as r')
      .withSchema(APP)
      .leftJoin('pos_orders as o', 'o.id', 'r.order_id')
      .join('branches as b', 'b.id', 'r.branch_id')
      .leftJoin('sec_users as u', 'u.id', 'r.waiter_user_id')
      .where('r.id', id)
      .select<ListRow[]>(
        'r.*',
        'o.daily_no as order_no',
        'b.name as branch_name',
        'u.full_name as waiter_name',
      )
      .first();

    if (!row) throw this.notFound();

    assertBranchInScope(scope, row.branch_id);

    const items = await this.db()('rtg_item_ratings')
      .withSchema(APP)
      .where({ rating_id: id })
      .orderBy('created_at')
      .select<ItemRatingRow[]>('*');
    const moderator = this.can(user, 'rtg.rating.moderate', row.branch_id);
    const flags = moderator
      ? await this.db()('rtg_flags')
          .withSchema(APP)
          .where({ rating_id: id })
          .orderBy('created_at')
          .select('*')
      : [];

    return {
      ...this.view(row, user),
      fraud_score: moderator ? row.fraud_score : null,
      items,
      flags,
    };
  }

  /* ---------- reply ---------- */

  async reply(
    id: string,
    dto: ReplyDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const row = await this.rowOf(id);

    assertBranchInScope(scope, row.branch_id);

    if (!this.can(user, 'rtg.rating.respond', row.branch_id)) {
      throw rtgError(
        HttpStatus.FORBIDDEN,
        'PERMISSION_DENIED',
        'You cannot reply in this branch.',
      );
    }

    if (row.status === 'hidden' || row.status === 'removed_soft') {
      throw rtgError(
        HttpStatus.CONFLICT,
        'RATING_NOT_RESPONDABLE',
        'A hidden or removed rating cannot be answered.',
      );
    }

    await this.db()('rtg_ratings').withSchema(APP).where({ id }).update({
      response_text: dto.text.trim(),
      responded_by: user.claims.sub,
      responded_at: new Date(),
    });

    return this.detail(id, user, scope);
  }

  /* ---------- moderation ---------- */

  async moderate(
    id: string,
    dto: ModerateDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const row = await this.rowOf(id);

    assertBranchInScope(scope, row.branch_id);

    if (!this.can(user, 'rtg.rating.moderate', row.branch_id)) {
      throw rtgError(
        HttpStatus.FORBIDDEN,
        'PERMISSION_DENIED',
        'You cannot moderate ratings in this branch.',
      );
    }

    const reason = dto.reason?.trim() ?? '';

    if (
      (dto.action === 'hide' || dto.action === 'remove') &&
      reason.length < 3
    ) {
      throw rtgError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'RATING_REASON_REQUIRED',
        'A reason is required to hide or remove a rating.',
      );
    }

    const allowed: Record<string, string[]> = {
      publish: ['flagged', 'hidden'],
      hide: ['published', 'flagged'],
      flag: ['published'],
      remove: ['published', 'flagged', 'hidden'],
    };
    const target: Record<string, string> = {
      publish: 'published',
      hide: 'hidden',
      flag: 'flagged',
      remove: 'removed_soft',
    };

    if (!allowed[dto.action].includes(row.status)) {
      throw rtgError(
        HttpStatus.CONFLICT,
        'RATING_INVALID_TRANSITION',
        `A ${row.status} rating cannot be set to ${target[dto.action]}.`,
      );
    }

    await this.db().transaction(async (trx) => {
      await trx('rtg_ratings')
        .withSchema(APP)
        .where({ id })
        .update({
          status: target[dto.action],
          moderation_reason: reason || null,
          moderated_by: user.claims.sub,
          moderated_at: new Date(),
        });

      if (dto.action === 'flag') {
        await trx('rtg_flags')
          .withSchema(APP)
          .insert({
            rating_id: id,
            flag_reason: 'manual',
            detail: reason || null,
          });
      }

      if (
        row.status === 'flagged' &&
        (dto.action === 'publish' || dto.action === 'remove')
      ) {
        await trx('rtg_flags')
          .withSchema(APP)
          .where({ rating_id: id, review_status: 'pending' })
          .update({
            review_status:
              dto.action === 'publish' ? 'confirmed_ok' : 'confirmed_fake',
            reviewed_by: user.claims.sub,
            reviewed_at: new Date(),
          });
      }
    });

    if (dto.action === 'publish') await this.alerts.evaluate(id);

    return this.detail(id, user, scope);
  }

  /* flagged ratings waiting for a decision */
  async flaggedQueue(scope: DataScope, branchId: string | undefined) {
    if (branchId) assertBranchInScope(scope, branchId);

    const q = this.db()('rtg_ratings as r')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'r.branch_id')
      .where('r.status', 'flagged')
      .orderBy('r.server_received_at', 'desc')
      .limit(200);

    applyBranchScope(q, 'r.branch_id', scope);

    if (branchId) void q.where('r.branch_id', branchId);

    return {
      items: await q.select<
        {
          id: string;
          branch_id: string;
          branch_name: string;
          overall_rating: number;
          comment: string | null;
          source_channel: string;
          fraud_score: number;
          server_received_at: Date;
        }[]
      >(
        'r.id',
        'r.branch_id',
        'b.name as branch_name',
        'r.overall_rating',
        'r.comment',
        'r.source_channel',
        'r.fraud_score',
        'r.server_received_at',
      ),
    };
  }

  /* ---------- staff entered ---------- */

  async createByStaff(
    dto: StaffRatingDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SubmitResult> {
    const order = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: dto.order_id })
      .select<{ branch_id: string; status: string }[]>('branch_id', 'status')
      .first();

    if (!order) {
      throw rtgError(
        HttpStatus.NOT_FOUND,
        'POS_ORDER_NOT_FOUND',
        'Order was not found.',
      );
    }

    assertBranchInScope(scope, order.branch_id);

    if (!RATEABLE_ORDER_STATUSES.includes(order.status)) {
      throw rtgError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'ORDER_NOT_CLOSED',
        'Only a finished order can be rated.',
      );
    }

    return this.submitter.submit(
      {
        order_id: dto.order_id,
        source_channel: 'staff',
        token_id: null,
        customer_id: dto.customer_id ?? null,
        entered_by: user.claims.sub,
        ip: null,
      },
      dto,
    );
  }

  /* ---------- helpers ---------- */

  private async rowOf(id: string): Promise<RatingRow> {
    const row = await this.db()('rtg_ratings')
      .withSchema(APP)
      .where({ id })
      .select<RatingRow[]>('*')
      .first();

    if (!row) throw this.notFound();

    return row;
  }

  private notFound() {
    return rtgError(
      HttpStatus.NOT_FOUND,
      'RATING_NOT_FOUND',
      'Rating was not found.',
    );
  }
}
