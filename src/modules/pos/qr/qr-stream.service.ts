import { Injectable } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';

import type { ListRequestsQueryDto } from './dto/qr-serve.dto';
import { QrConvertService } from './qr-convert.service';
import { QrNotifyService } from './qr-notify.service';
import { QrRequestsService } from './qr-requests.service';

/*
 * F4 - the snapshot behind GET /pos/qr/stream (floor screen / waiter): the
 * active calls (red ones first), the drafts waiting for the waiter and the
 * unread notifications. The stream sends an event only when it changes, so
 * the snapshot holds no "waiting for N seconds" counters - clients compute
 * them from created_at / since.
 */
@Injectable()
export class QrStreamService {
  constructor(
    private readonly requests: QrRequestsService,
    private readonly drafts: QrConvertService,
    private readonly notify: QrNotifyService,
  ) {}

  async snapshot(
    query: ListRequestsQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const [requests, drafts, notifications] = await Promise.all([
      this.requests.list(
        { branch_id: query.branch_id, mine: query.mine },
        user,
        scope,
      ),
      this.drafts.list(
        { branch_id: query.branch_id, mine: query.mine },
        user,
        scope,
      ),
      this.notify.list(
        { branch_id: query.branch_id, unread: 'true', limit: 20 },
        user,
        scope,
      ),
    ]);

    return {
      branch_id: query.branch_id,
      requests: requests.map((r) => ({
        id: r.id,
        table_id: r.table_id,
        table_code: r.table_code,
        section_name: r.section_name,
        type: r.type,
        sub_type: r.sub_type,
        note: r.note,
        status: r.status,
        press_count: r.press_count,
        created_at: r.created_at,
        since: r.since,
        assigned_user_id: r.assigned_user_id,
        assigned_name: r.assigned_name,
        is_red: r.is_red,
        escalated_at: r.escalated_at,
      })),
      drafts: drafts.map((d) => ({
        id: d.id,
        table_id: d.table_id,
        table_code: d.table_code,
        section_name: d.section_name,
        status: d.status,
        mode: d.mode,
        item_count: d.item_count,
        has_allergy_warning: (d.allergy_warnings?.length ?? 0) > 0,
        assigned_user_id: d.assigned_user_id,
        submitted_at: d.submitted_at,
      })),
      notifications,
    };
  }
}
