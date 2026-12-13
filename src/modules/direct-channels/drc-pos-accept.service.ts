import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import { DrcOrdersService } from './drc-orders.service';
import { DrcPosBridgeService } from './drc-pos-bridge.service';
import { APP, errorMessage } from './drc.constants';

/*
 * D16 - the cashier accepts an online order on HIS terminal, under HIS name.
 * One claim per order (pos_claimed_at), so two cashiers cannot accept the same
 * order: the second one gets 409 DRC_ORDER_ALREADY_ACCEPTED + the POS order id.
 */
@Injectable()
export class DrcPosAcceptService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly orders: DrcOrdersService,
    private readonly bridge: DrcPosBridgeService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  list(
    query: { branch_id: string; status?: string; limit?: number },
    scope: DataScope,
  ) {
    return this.orders.listOnline(query, scope);
  }

  async accept(
    id: string,
    terminalId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const row = await this.orders.loadForAccept(id, scope);

    if (row.pos_order_id) {
      /* F2: the same cashier repeating the call (retry / second device of the same login) gets the same answer, not an error */
      const prior = row as unknown as {
        accepted_by?: string | null;
        accepted_at?: Date | null;
      };

      if (prior.accepted_by === user.claims.sub) {
        return {
          id,
          status: 'accepted',
          pos_order_id: row.pos_order_id,
          accepted_at: prior.accepted_at ?? null,
        };
      }

      throw this.already(row.pos_order_id);
    }

    if (row.status !== 'placed') {
      throw new ConflictException({
        code: 'DRC_ORDER_NOT_ACCEPTABLE',
        message:
          row.status === 'pending_payment'
            ? 'The customer has not finished the online payment yet.'
            : 'This order is not open any more.',
      });
    }

    const terminal = await this.db()('pos_terminals')
      .withSchema(APP)
      .where({ id: terminalId })
      .select<{ id: string; branch_id: string }[]>('id', 'branch_id')
      .first();

    if (!terminal) {
      throw new NotFoundException({
        code: 'POS_TERMINAL_NOT_FOUND',
        message: 'The terminal was not found.',
      });
    }

    assertBranchInScope(scope, terminal.branch_id);

    if (terminal.branch_id !== row.branch_id) {
      throw new UnprocessableEntityException({
        code: 'DRC_TERMINAL_OTHER_BRANCH',
        message: 'The terminal belongs to another branch than the order.',
      });
    }

    const claimed = await this.db()('drc_orders')
      .withSchema(APP)
      .where({ id, status: 'placed' })
      .whereNull('pos_order_id')
      .andWhere((b) => {
        void b
          .whereNull('pos_claimed_at')
          .orWhere('pos_claimed_at', '<', new Date(Date.now() - 2 * 60_000));
      })
      .update({ pos_claimed_at: new Date() })
      .returning<{ id: string }[]>('id');

    if (claimed.length === 0) {
      const fresh = await this.orders.loadForAccept(id, scope);

      if (fresh.pos_order_id) throw this.already(fresh.pos_order_id);

      throw new ConflictException({
        code: 'DRC_ORDER_BUSY',
        message: 'Another cashier is accepting this order right now.',
      });
    }

    try {
      const posId = await this.bridge.acceptAt(id, terminalId, user, scope);
      const acceptedAt = new Date();

      await this.db()('drc_orders').withSchema(APP).where({ id }).update({
        pos_order_id: posId,
        accepted_at: acceptedAt,
        accepted_by: user.claims.sub,
        pos_error: null,
        pos_claimed_at: null,
        updated_at: acceptedAt,
      });

      return {
        id,
        status: 'accepted',
        pos_order_id: posId,
        accepted_at: acceptedAt,
      };
    } catch (error) {
      await this.db()('drc_orders')
        .withSchema(APP)
        .where({ id })
        .update({ pos_claimed_at: null, updated_at: new Date() });

      throw error;
    }
  }

  /* the older two-step flow of the frontend: the POS order was already built, only link it */
  async link(
    id: string,
    posOrderId: string,
    terminalId: string | undefined,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const row = await this.orders.loadForAccept(id, scope);

    if (row.pos_order_id) {
      if (row.pos_order_id === posOrderId) {
        return {
          id,
          status: 'accepted',
          pos_order_id: posOrderId,
          accepted_at: row.accepted_at,
        };
      }

      throw this.already(row.pos_order_id);
    }

    if (row.status !== 'placed') {
      throw new ConflictException({
        code: 'DRC_ORDER_NOT_ACCEPTABLE',
        message: 'This order is not open any more.',
      });
    }

    const pos = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: posOrderId })
      .select<{ id: string; branch_id: string }[]>('id', 'branch_id')
      .first();

    if (!pos || pos.branch_id !== row.branch_id) {
      throw new UnprocessableEntityException({
        code: 'DRC_POS_ORDER_MISMATCH',
        message: 'The POS order does not exist or is in another branch.',
      });
    }

    const acceptedAt = new Date();
    const updated = await this.db()('drc_orders')
      .withSchema(APP)
      .where({ id, status: 'placed' })
      .whereNull('pos_order_id')
      .update({
        pos_order_id: posOrderId,
        accepted_at: acceptedAt,
        accepted_by: user.claims.sub,
        pos_error: null,
        updated_at: acceptedAt,
      });

    if (updated === 0) {
      const fresh = await this.orders.loadForAccept(id, scope);

      throw this.already(fresh.pos_order_id ?? posOrderId);
    }

    await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: posOrderId })
      .update({ source_channel: row.channel })
      .catch((error: unknown) => {
        void errorMessage(error);
      });

    void terminalId;

    return {
      id,
      status: 'accepted',
      pos_order_id: posOrderId,
      accepted_at: acceptedAt,
    };
  }

  async reject(id: string, reason: string | undefined, scope: DataScope) {
    return this.orders.cancelByStaff(id, scope, reason, true);
  }

  private already(posOrderId: string): ConflictException {
    return new ConflictException({
      code: 'DRC_ORDER_ALREADY_ACCEPTED',
      message: 'This order was already accepted.',
      pos_order_id: posOrderId,
    });
  }
}
