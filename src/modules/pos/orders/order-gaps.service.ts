import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';

import { OrderEventsService } from './order-events.service';
import { OrderOpsService } from './order-ops.service';
import { OrdersService } from './orders.service';

const APP = 'app';

export interface SplitShareRow {
  id: string;
  order_id: string;
  seat_no: number;
  amount: string;
  status: string;
  payment_id: string | null;
  paid_at: Date | null;
  created_at: Date;
}

export interface CallNoteRow {
  id: string;
  order_id: string;
  author_user_id: string;
  text: string;
  created_at: Date;
}

interface LockedOrder {
  id: string;
  branch_id: string;
  status: string;
}

/*
 * B18 — append-only call notes (the order's own notes field is untouched);
 * D1 — equal-split slots: N share rows that payments can settle one by one.
 */
@Injectable()
export class OrderGapsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly orders: OrdersService,
    private readonly ops: OrderOpsService,
    private readonly events: OrderEventsService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ----------------------------- B18 notes ------------------------- */

  async addNote(
    orderId: string,
    text: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    /* the caller must be able to see the order */
    await this.orders.get(orderId, user, scope);

    await this.db().transaction(async (trx) => {
      const order = await trx('pos_orders')
        .withSchema(APP)
        .where({ id: orderId })
        .forUpdate()
        .select<LockedOrder[]>('id', 'branch_id', 'status')
        .first();

      if (!order) {
        throw new NotFoundException({
          code: 'POS_ORDER_NOT_FOUND',
          message: 'Order was not found.',
        });
      }

      if (
        !hasPermissionForBranch(
          user.authorization.assignments,
          'pos.order.update',
          order.branch_id,
        )
      ) {
        throw new ForbiddenException({
          code: 'PERMISSION_DENIED',
          message: 'You cannot add notes in this branch.',
        });
      }

      const [note] = await trx('pos_order_notes')
        .withSchema(APP)
        .insert({
          order_id: orderId,
          author_user_id: user.claims.sub,
          text,
        })
        .returning<CallNoteRow[]>('*');

      await this.events.append(
        trx,
        orderId,
        'call_note_added',
        user.claims.sub,
        {
          note_id: note.id,
        },
      );
    });

    return this.listNotes(orderId, user, scope);
  }

  async listNotes(
    orderId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    await this.orders.get(orderId, user, scope);

    const items = await this.db()('pos_order_notes')
      .withSchema(APP)
      .where({ order_id: orderId })
      .orderBy('created_at')
      .select<CallNoteRow[]>('*');

    return { items };
  }

  /* ----------------------------- D1 shares ------------------------- */

  async createEqualShares(
    orderId: string,
    parts: number,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const preview = await this.ops.splitEqual(orderId, parts, user, scope);

    await this.db().transaction(async (trx) => {
      const order = await trx('pos_orders')
        .withSchema(APP)
        .where({ id: orderId })
        .forUpdate()
        .select<LockedOrder[]>('id', 'branch_id', 'status')
        .first();

      if (!order) {
        throw new NotFoundException({
          code: 'POS_ORDER_NOT_FOUND',
          message: 'Order was not found.',
        });
      }

      assertBranchInScope(scope, order.branch_id);

      if (
        !hasPermissionForBranch(
          user.authorization.assignments,
          'pos.order.update',
          order.branch_id,
        )
      ) {
        throw new ForbiddenException({
          code: 'PERMISSION_DENIED',
          message: 'You cannot split orders in this branch.',
        });
      }

      const paid = await trx('pos_split_shares')
        .withSchema(APP)
        .where({ order_id: orderId, status: 'paid' })
        .select<{ id: string }[]>('id')
        .first();

      if (paid) {
        throw new ConflictException({
          code: 'POS_SHARES_ALREADY_PAID',
          message: 'A share was already paid; the split cannot be redone.',
        });
      }

      /* redoing the split replaces the open shares */
      await trx('pos_split_shares')
        .withSchema(APP)
        .where({ order_id: orderId, status: 'open' })
        .update({ status: 'cancelled' });
      await trx('pos_split_shares')
        .withSchema(APP)
        .insert(
          preview.parts.map((p) => ({
            order_id: orderId,
            seat_no: p.part_no,
            amount: p.amount,
            created_by: user.claims.sub,
          })),
        );
      await this.events.append(
        trx,
        orderId,
        'split_equal_created',
        user.claims.sub,
        {
          parts,
          total: preview.total,
        },
      );
    });

    return this.listShares(orderId, user, scope);
  }

  async listShares(
    orderId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    await this.orders.get(orderId, user, scope);

    const items = await this.db()('pos_split_shares')
      .withSchema(APP)
      .where({ order_id: orderId })
      .whereNot('status', 'cancelled')
      .orderBy('seat_no')
      .select<SplitShareRow[]>('*');

    return { order_id: orderId, items };
  }
}
