import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';

import type { CreateServiceRequestDto } from './dto/qr-public.dto';
import type { ListRequestsQueryDto } from './dto/qr-serve.dto';
import { QrNotifyService } from './qr-notify.service';
import { APP, ACTIVE_REQUEST_STATUSES, isUnique } from './qr.constants';
import type { LooseSessionContext, RequestRow } from './qr.types';

const LABELS: Record<string, string> = {
  call_waiter: 'is calling the waiter',
  order_more: 'wants to order more',
  bill: 'asks for the bill',
  need_service: 'needs service',
  help_complaint: 'needs help / has a complaint',
};

export interface StaffRequestRow extends RequestRow {
  table_code: string;
  section_id: string;
  section_name: string;
  assigned_name: string | null;
  /* Q1: the waiter list shape (assigned_to = assigned_user_id) */
  assigned_to: string | null;
}

/*
 * F2 / F4 / F5 - service requests. One ACTIVE request per table + type (+ the
 * need_service sub type): pressing again only refreshes "since" and bumps
 * press_count. Escalation uses the FIRST press (created_at), so a repeat
 * press can never postpone it.
 */
@Injectable()
export class QrRequestsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly notify: QrNotifyService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------- guest side ---------- */

  async create(ctx: LooseSessionContext, dto: CreateServiceRequestDto) {
    if (dto.sub_type && dto.type !== 'need_service') {
      throw new UnprocessableEntityException({
        code: 'QR_SUBTYPE_INVALID',
        message: 'A sub type is only allowed for need_service.',
      });
    }

    const subType =
      dto.type === 'need_service' ? (dto.sub_type ?? 'other') : null;

    const attempt = async (): Promise<{ row: RequestRow; repeated: boolean }> =>
      this.db().transaction(async (trx) => {
        const find = trx('qr_service_requests')
          .withSchema(APP)
          .where({ table_id: ctx.table.id, type: dto.type })
          .whereIn('status', ACTIVE_REQUEST_STATUSES);

        if (subType === null) void find.whereNull('sub_type');
        else void find.where('sub_type', subType);

        const existing = await find
          .forUpdate()
          .select<RequestRow[]>('*')
          .first();

        if (existing) {
          const patch: Record<string, unknown> = {
            since: new Date(),
            press_count: trx.raw('press_count + 1'),
          };

          if (dto.note) patch.note = dto.note;

          const [row] = await trx('qr_service_requests')
            .withSchema(APP)
            .where({ id: existing.id })
            .update(patch)
            .returning<RequestRow[]>('*');

          return { row, repeated: true };
        }

        const assigned = await this.notify.assignWaiter(
          ctx.table.section_id,
          ctx.order?.responsible_user_id ?? null,
        );
        const [row] = await trx('qr_service_requests')
          .withSchema(APP)
          .insert({
            branch_id: ctx.table.branch_id,
            table_id: ctx.table.id,
            session_id: ctx.session.id,
            type: dto.type,
            sub_type: subType,
            note: dto.note ?? null,
            device_id: dto.device_id ?? null,
            assigned_user_id: assigned,
          })
          .returning<RequestRow[]>('*');

        return { row, repeated: false };
      });

    let result: { row: RequestRow; repeated: boolean };

    try {
      result = await attempt();
    } catch (error) {
      /* two phones pressed at the same instant: the second one becomes a repeat press */
      if (!isUnique(error)) throw error;

      result = await attempt();
    }

    await this.notify.push({
      branchId: ctx.table.branch_id,
      kind: result.repeated ? 'request_repeat' : 'request_new',
      severity: result.repeated ? 'warning' : 'info',
      title: `Table ${ctx.table.code} ${LABELS[dto.type] ?? dto.type}${subType ? ` (${subType})` : ''}`,
      targetRole: 'waiter',
      targetUserId: result.row.assigned_user_id,
      tableId: ctx.table.id,
      requestId: result.row.id,
    });

    return {
      id: result.row.id,
      type: result.row.type,
      sub_type: result.row.sub_type,
      status: result.row.status,
      since: result.row.since,
      press_count: result.row.press_count,
      repeated: result.repeated,
    };
  }

  /* what the guest phones show: the table's active requests */
  async listForSession(ctx: LooseSessionContext) {
    return this.db()('qr_service_requests')
      .withSchema(APP)
      .where({ table_id: ctx.table.id })
      .whereIn('status', ACTIVE_REQUEST_STATUSES)
      .orderBy('created_at', 'asc')
      .select<
        Pick<
          RequestRow,
          'id' | 'type' | 'sub_type' | 'status' | 'since' | 'press_count'
        >[]
      >('id', 'type', 'sub_type', 'status', 'since', 'press_count');
  }

  async cancel(ctx: LooseSessionContext, id: string) {
    const rows = await this.db()('qr_service_requests')
      .withSchema(APP)
      .where({ id, table_id: ctx.table.id })
      .whereIn('status', ACTIVE_REQUEST_STATUSES)
      .update({ status: 'cancelled', cancel_reason: 'cancelled_by_guest' })
      .returning<{ id: string }[]>('id');

    if (rows.length === 0) {
      throw new NotFoundException({
        code: 'QR_REQUEST_NOT_FOUND',
        message: 'There is no active request with this id on your table.',
      });
    }

    return { id, status: 'cancelled' };
  }

  /* ---------- waiter side ---------- */

  private assertServe(user: AuthenticatedUserContext, branchId: string): void {
    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        'pos.qr.serve',
        branchId,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot serve QR requests in this branch.',
      });
    }
  }

  async mySections(userId: string): Promise<string[]> {
    const rows = await this.db()('qr_section_waiters')
      .withSchema(APP)
      .where({ user_id: userId })
      .select<{ section_id: string }[]>('section_id');

    return rows.map((r) => r.section_id);
  }

  private staffQuery(): Knex.QueryBuilder {
    return this.db()('qr_service_requests as r')
      .withSchema(APP)
      .join('tbl_tables as t', 't.id', 'r.table_id')
      .join('tbl_sections as s', 's.id', 't.section_id')
      .leftJoin('sec_users as u', 'u.id', 'r.assigned_user_id');
  }

  private static readonly STAFF_COLUMNS = [
    'r.*',
    't.code as table_code',
    't.section_id as section_id',
    's.name as section_name',
    'u.full_name as assigned_name',
  ];

  async list(
    query: ListRequestsQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<StaffRequestRow[]> {
    assertBranchInScope(scope, query.branch_id);
    this.assertServe(user, query.branch_id);

    const builder = this.staffQuery().where('r.branch_id', query.branch_id);

    applyBranchScope(builder, 'r.branch_id', scope);

    if (query.status) void builder.where('r.status', query.status);
    else void builder.whereIn('r.status', ACTIVE_REQUEST_STATUSES);

    if (query.mine === 'true') {
      const userId = user.claims.sub;
      const sections = await this.mySections(userId);

      void builder.where((b) => {
        void b.where('r.assigned_user_id', userId).orWhere((c) => {
          void c
            .whereNull('r.assigned_user_id')
            .whereIn('t.section_id', sections);
        });
      });
    }

    const rows = await builder
      .orderBy([
        { column: 'r.is_red', order: 'desc' },
        { column: 'r.created_at' },
      ])
      .select<StaffRequestRow[]>(QrRequestsService.STAFF_COLUMNS);

    return rows.map((row) => ({ ...row, assigned_to: row.assigned_user_id }));
  }

  private async load(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<RequestRow> {
    const row = await this.db()('qr_service_requests')
      .withSchema(APP)
      .where({ id })
      .select<RequestRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'QR_REQUEST_NOT_FOUND',
        message: 'Request was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);
    this.assertServe(user, row.branch_id);

    return row;
  }

  async acknowledge(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const request = await this.load(id, user, scope);
    const userId = user.claims.sub;
    const [row] = await this.db()('qr_service_requests')
      .withSchema(APP)
      .where({ id, status: 'pending' })
      .update({
        status: 'acknowledged',
        acknowledged_by: userId,
        acknowledged_at: new Date(),
        response_seconds: this.db().raw(
          'EXTRACT(EPOCH FROM (now() - created_at))::int',
        ),
        assigned_user_id: this.db().raw('COALESCE(assigned_user_id, ?)', [
          userId,
        ]),
      })
      .returning<RequestRow[]>('*');

    if (row) return row;

    if (request.status === 'acknowledged') return request;

    throw new ConflictException({
      code: 'QR_REQUEST_CLOSED',
      message: `The request is already ${request.status}.`,
    });
  }

  async resolve(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    const request = await this.load(id, user, scope);
    const userId = user.claims.sub;
    const db = this.db();
    const [row] = await db('qr_service_requests')
      .withSchema(APP)
      .where({ id })
      .whereIn('status', ACTIVE_REQUEST_STATUSES)
      .update({
        status: 'resolved',
        resolved_by: userId,
        resolved_at: new Date(),
        acknowledged_at: db.raw('COALESCE(acknowledged_at, now())'),
        acknowledged_by: db.raw('COALESCE(acknowledged_by, ?)', [userId]),
        response_seconds: db.raw(
          'COALESCE(response_seconds, EXTRACT(EPOCH FROM (now() - created_at))::int)',
        ),
        assigned_user_id: db.raw('COALESCE(assigned_user_id, ?)', [userId]),
      })
      .returning<RequestRow[]>('*');

    if (row) return row;

    if (request.status === 'resolved') return request;

    throw new ConflictException({
      code: 'QR_REQUEST_CLOSED',
      message: `The request is already ${request.status}.`,
    });
  }

  async reassign(
    id: string,
    userId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const request = await this.load(id, user, scope);
    const target = await this.db()('sec_users')
      .withSchema(APP)
      .where({ id: userId })
      .select<{ id: string; status: string }[]>('id', 'status')
      .first();

    if (!target || target.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'QR_ASSIGNEE_INVALID',
        message: 'The employee does not exist or is not active.',
      });
    }

    if (!ACTIVE_REQUEST_STATUSES.includes(request.status)) {
      throw new ConflictException({
        code: 'QR_REQUEST_CLOSED',
        message: `The request is already ${request.status}.`,
      });
    }

    const [row] = await this.db()('qr_service_requests')
      .withSchema(APP)
      .where({ id })
      .update({ assigned_user_id: userId })
      .returning<RequestRow[]>('*');

    await this.notify.push({
      branchId: request.branch_id,
      kind: 'request_assigned',
      title: 'A request was assigned to you',
      targetRole: 'waiter',
      targetUserId: userId,
      tableId: request.table_id,
      requestId: id,
    });

    return row;
  }

  /* ---------- escalation (job) ---------- */

  /* F4: pending longer than the branch's N minutes -> red + a manager notification */
  async escalateDue(): Promise<number> {
    const due = await this.db()('qr_service_requests as r')
      .withSchema(APP)
      .join('tbl_tables as t', 't.id', 'r.table_id')
      .leftJoin('qr_settings as s', 's.branch_id', 'r.branch_id')
      .where('r.status', 'pending')
      .whereNull('r.escalated_at')
      .whereRaw(
        'r.created_at < now() - make_interval(mins => COALESCE(s.escalation_minutes, 3))',
      )
      .select<
        {
          id: string;
          branch_id: string;
          table_id: string;
          type: string;
          table_code: string;
          minutes: number | null;
        }[]
      >(
        'r.id',
        'r.branch_id',
        'r.table_id',
        'r.type',
        't.code as table_code',
        's.escalation_minutes as minutes',
      );
    let count = 0;

    for (const request of due) {
      const rows = await this.db()('qr_service_requests')
        .withSchema(APP)
        .where({ id: request.id, status: 'pending' })
        .whereNull('escalated_at')
        .update({ escalated_at: new Date(), is_red: true })
        .returning<{ id: string }[]>('id');

      if (rows.length === 0) continue;

      count += 1;
      await this.notify.push({
        branchId: request.branch_id,
        kind: 'request_escalated',
        severity: 'red',
        title: `Table ${request.table_code} ${LABELS[request.type] ?? request.type} - nobody answered for ${request.minutes ?? 3} min`,
        targetRole: 'manager',
        tableId: request.table_id,
        requestId: request.id,
      });
    }

    return count;
  }
}
