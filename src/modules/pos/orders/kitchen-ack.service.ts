import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import { NotificationsService } from '../../notifications/notifications.service';

import type { AckListQueryDto } from './dto/wave.dto';
import type { AckChangeType } from './post-send-hooks.service';

const APP = 'app';
export const DEFAULT_ACK_ESCALATE_SECONDS = 120;

export interface AckRow {
  id: string;
  branch_id: string;
  order_id: string;
  line_id: string;
  station_id: string | null;
  change_type: AckChangeType;
  summary: string;
  details: unknown;
  status: string;
  created_by: string;
  created_at: Date;
  escalated_at: Date | null;
  acknowledged_by: string | null;
  acknowledged_at: Date | null;
}

export interface AckListItem extends AckRow {
  daily_no: number;
  table_code: string | null;
  line_name: string;
  seconds_waiting: number;
}

interface OverdueRow {
  id: string;
  branch_id: string;
  order_id: string;
  summary: string;
  daily_no: number;
  seconds: number;
}

/*
 * FR-POS-060 — the kitchen must acknowledge every change to an item it
 * already has (void, modifier edit, swap). Unacknowledged changes escalate
 * after the branch's delay (default 120 s) to the holders of
 * pos.void.approve in the branch (shift supervisor / manager).
 */
@Injectable()
export class KitchenAckService {
  private readonly logger = new Logger(KitchenAckService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly notifications: NotificationsService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async list(
    query: AckListQueryDto,
    scope: DataScope,
  ): Promise<{ items: AckListItem[]; escalate_after_seconds: number }> {
    assertBranchInScope(scope, query.branch_id);

    const status = query.status ?? 'open';
    const rows = await this.db()('pos_kitchen_change_acks as a')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'a.order_id')
      .join('pos_order_lines as l', 'l.id', 'a.line_id')
      .leftJoin('tbl_tables as t', 't.id', 'o.table_id')
      .where('a.branch_id', query.branch_id)
      .modify((q) => {
        if (status === 'open')
          void q.whereIn('a.status', ['pending', 'escalated']);
        else void q.where('a.status', status);

        if (query.station_id) {
          void q.where((w) => {
            void w
              .where('a.station_id', query.station_id as string)
              .orWhereNull('a.station_id');
          });
        }
      })
      .orderBy('a.created_at', status === 'acknowledged' ? 'desc' : 'asc')
      .limit(query.limit ?? 100)
      .select<
        (AckRow & {
          daily_no: number;
          table_code: string | null;
          line_name: string;
        })[]
      >('a.*', 'o.daily_no', 't.code as table_code', 'l.name as line_name');
    const settings = await this.settings(query.branch_id);
    return {
      items: rows.map((r) => ({
        ...r,
        seconds_waiting: Math.max(
          0,
          Math.round(
            ((r.acknowledged_at ?? new Date()).getTime() -
              r.created_at.getTime()) /
              1000,
          ),
        ),
      })),
      escalate_after_seconds: settings.ack_escalate_seconds,
    };
  }

  async settings(
    branchId: string,
  ): Promise<{ branch_id: string; ack_escalate_seconds: number }> {
    const row = await this.db()('pos_wave_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<{ ack_escalate_seconds: number }[]>('ack_escalate_seconds')
      .first();

    return {
      branch_id: branchId,
      ack_escalate_seconds:
        row?.ack_escalate_seconds ?? DEFAULT_ACK_ESCALATE_SECONDS,
    };
  }

  getSettings(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    return this.settings(branchId);
  }

  async setSettings(
    branchId: string,
    seconds: number,
    userId: string,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, branchId);

    const patch = {
      ack_escalate_seconds: seconds,
      updated_by: userId,
      updated_at: new Date(),
    };

    await this.db()('pos_wave_settings')
      .withSchema(APP)
      .insert({ branch_id: branchId, ...patch })
      .onConflict('branch_id')
      .merge(patch);

    return this.settings(branchId);
  }

  private async acknowledgeOne(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<AckRow> {
    return this.db().transaction(async (trx) => {
      const ack = await trx('pos_kitchen_change_acks')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .select<AckRow[]>('*')
        .first();

      if (!ack) {
        throw new NotFoundException({
          code: 'POS_ACK_NOT_FOUND',
          message: 'The change notice was not found.',
        });
      }

      assertBranchInScope(scope, ack.branch_id);

      if (
        !hasPermissionForBranch(
          user.authorization.assignments,
          'pos.kitchen.update',
          ack.branch_id,
        )
      ) {
        throw new ForbiddenException({
          code: 'PERMISSION_DENIED',
          message: 'You cannot update kitchen lines in this branch.',
        });
      }

      if (ack.status === 'acknowledged') {
        throw new ConflictException({
          code: 'POS_ACK_ALREADY',
          message: 'The change was already acknowledged.',
        });
      }

      const [row] = await trx('pos_kitchen_change_acks')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'acknowledged',
          acknowledged_by: user.claims.sub,
          acknowledged_at: new Date(),
        })
        .returning<AckRow[]>('*');

      return row;
    });
  }

  acknowledge(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    return this.acknowledgeOne(id, user, scope);
  }

  /* already acknowledged ids are skipped, not an error */
  async acknowledgeMany(
    ids: string[],
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const done: string[] = [];
    const skipped: string[] = [];

    for (const id of [...new Set(ids)]) {
      try {
        await this.acknowledgeOne(id, user, scope);
        done.push(id);
      } catch (error) {
        if (error instanceof ConflictException) {
          skipped.push(id);
          continue;
        }

        throw error;
      }
    }

    return { acknowledged: done, skipped };
  }

  /* Job: pending longer than the branch delay -> escalated + notify the supervisors */
  async escalateOverdue(): Promise<number> {
    const rows = await this.db()('pos_kitchen_change_acks as a')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'a.order_id')
      .leftJoin('pos_wave_settings as s', 's.branch_id', 'a.branch_id')
      .where('a.status', 'pending')
      .whereRaw(
        `a.created_at < now() - make_interval(secs => COALESCE(s.ack_escalate_seconds, ?))`,
        [DEFAULT_ACK_ESCALATE_SECONDS],
      )
      .limit(200)
      .select<OverdueRow[]>(
        'a.id',
        'a.branch_id',
        'a.order_id',
        'a.summary',
        'o.daily_no',
        this.db().raw(
          'EXTRACT(EPOCH FROM (now() - a.created_at))::int AS seconds',
        ),
      );
    let count = 0;

    for (const row of rows) {
      const changed = await this.db()('pos_kitchen_change_acks')
        .withSchema(APP)
        .where({ id: row.id, status: 'pending' })
        .update({ status: 'escalated', escalated_at: new Date() });

      if (changed === 0) continue;

      count += 1;
      await this.notifications.notifySafe({
        type: 'pos.kitchen_change_unacked',
        params: {
          order_no: row.daily_no,
          summary: row.summary,
          seconds: row.seconds,
        },
        entity: {
          kind: 'pos_kitchen_change_ack',
          id: row.id,
          label: `#${row.daily_no}`,
        },
        branchId: row.branch_id,
        recipients: {
          permissions: [{ code: 'pos.void.approve', branchId: row.branch_id }],
        },
        dedupeKey: `pos_kitchen_ack:${row.id}`,
      });
    }

    if (count > 0)
      this.logger.warn(`${count} kitchen change notice(s) escalated`);

    return count;
  }
}
