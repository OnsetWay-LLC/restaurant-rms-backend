import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';

import { DiscountsService } from './discounts.service';
import { OrderKitchenService } from './order-kitchen.service';
import { eventPayload, loadUndoable } from './order-undo';

const APP = 'app';

/*
 * B9 — "undo" of the last approved operation (void line, discount, comp) by
 * the same user within 10 seconds. The change is reverted through the
 * services that did it, and the trail gets an operation_undone event (the
 * original event stays: the trail is append-only).
 */
@Injectable()
export class OrderUndoService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly discounts: DiscountsService,
    private readonly kitchen: OrderKitchenService,
  ) {}

  async undo(
    orderId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const db = this.databaseService.getConnection();
    const order = await db('pos_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<{ id: string; branch_id: string }[]>('id', 'branch_id')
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
        'pos.order.undo',
        order.branch_id,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot undo operations in this branch.',
      });
    }

    const last = await loadUndoable(db, orderId, user.claims.sub);

    if (last.event_type === 'line_voided') {
      return this.kitchen.undoVoid(orderId, last.seq, user, scope);
    }

    const discountId = eventPayload(last).discount_id;

    if (typeof discountId !== 'string') {
      throw new UnprocessableEntityException({
        code: 'POS_UNDO_NOT_ALLOWED',
        message: 'The last operation cannot be undone.',
      });
    }

    return this.discounts.remove(orderId, discountId, user, scope, last.seq);
  }
}
