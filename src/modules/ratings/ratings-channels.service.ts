import { HttpStatus, Injectable } from '@nestjs/common';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import type { SubmitRatingDto } from './dto/ratings.dto';
import { RatingLinksService } from './ratings-links.service';
import { RatingSubmitService } from './ratings-submit.service';
import {
  APP,
  RATEABLE_ORDER_STATUSES,
  TOKEN_SHAPE,
  rtgError,
} from './ratings.constants';
import type { LinkView, RatingForm, SubmitResult } from './ratings.types';

export interface RtgDrcSession {
  id: string;
  customer_id: string | null;
}

/*
 * The ways a customer reaches the form besides the receipt link:
 *  - table QR session  (`ratings/public/qr/:session`)
 *  - DRC session       (`ratings/public/direct/orders/:drcOrderId`, Bearer drc_...)
 * Both resolve to the POS order and then use the same link / submit rules.
 */
@Injectable()
export class RatingChannelsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly links: RatingLinksService,
    private readonly submitter: RatingSubmitService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* staff: the link of an order (created when missing) */
  async linkFor(
    orderId: string,
    scope: DataScope,
    renew: boolean,
  ): Promise<LinkView> {
    const order = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<{ branch_id: string }[]>('branch_id')
      .first();

    if (!order) {
      throw rtgError(
        HttpStatus.NOT_FOUND,
        'POS_ORDER_NOT_FOUND',
        'Order was not found.',
      );
    }

    assertBranchInScope(scope, order.branch_id);

    return this.links.ensureForOrder(orderId, renew);
  }

  /* staff: the branch must exist and be in scope */
  assertBranch(branchId: string, scope: DataScope): void {
    assertBranchInScope(scope, branchId);
  }

  /* ---------- table QR session ---------- */

  private async orderOfQrSession(session: string): Promise<string> {
    if (!TOKEN_SHAPE.test(session)) {
      throw rtgError(
        HttpStatus.NOT_FOUND,
        'RATING_SESSION_NOT_FOUND',
        'This table session was not found.',
      );
    }

    const row = await this.db()('qr_table_sessions')
      .withSchema(APP)
      .where({ token: session })
      .select<{ order_id: string | null }[]>('order_id')
      .first();

    if (!row) {
      throw rtgError(
        HttpStatus.NOT_FOUND,
        'RATING_SESSION_NOT_FOUND',
        'This table session was not found.',
      );
    }

    if (!row.order_id) {
      throw rtgError(
        HttpStatus.CONFLICT,
        'RATING_NO_ORDER_YET',
        'There is no order on this table session to rate yet.',
      );
    }

    return row.order_id;
  }

  async qrForm(session: string): Promise<RatingForm> {
    const orderId = await this.orderOfQrSession(session);
    const link = await this.links.ensureForOrder(orderId);

    return this.links.formFor(link.token);
  }

  async qrSubmit(
    session: string,
    dto: SubmitRatingDto,
    ip: string | null,
  ): Promise<SubmitResult> {
    const orderId = await this.orderOfQrSession(session);
    const link = await this.links.ensureForOrder(orderId);
    const token = await this.links.resolve(link.token);

    return this.submitter.submit(
      {
        order_id: orderId,
        source_channel: 'table_qr',
        token_id: token.id,
        customer_id: null,
        entered_by: null,
        ip,
      },
      dto,
    );
  }

  /* ---------- DRC (web / app) ---------- */

  private async orderOfDrc(
    drcOrderId: string,
    session: RtgDrcSession,
  ): Promise<{ order_id: string; customer_id: string | null }> {
    const row = await this.db()('drc_orders')
      .withSchema(APP)
      .where({ id: drcOrderId })
      .select<
        {
          pos_order_id: string | null;
          session_id: string | null;
          customer_id: string | null;
        }[]
      >('pos_order_id', 'session_id', 'customer_id')
      .first();
    const mine =
      !!row &&
      (row.session_id === session.id ||
        (row.customer_id !== null && row.customer_id === session.customer_id));

    if (!row || !mine) {
      throw rtgError(
        HttpStatus.NOT_FOUND,
        'DRC_ORDER_NOT_FOUND',
        'Order was not found.',
      );
    }

    if (!row.pos_order_id) {
      throw rtgError(
        HttpStatus.CONFLICT,
        'RATING_ORDER_NOT_READY',
        'The order is not finished yet.',
      );
    }

    const order = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: row.pos_order_id })
      .select<{ status: string }[]>('status')
      .first();

    if (!order || !RATEABLE_ORDER_STATUSES.includes(order.status)) {
      throw rtgError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'ORDER_NOT_CLOSED',
        'Only a finished order can be rated.',
      );
    }

    return { order_id: row.pos_order_id, customer_id: row.customer_id };
  }

  async directForm(
    drcOrderId: string,
    session: RtgDrcSession,
  ): Promise<RatingForm> {
    const found = await this.orderOfDrc(drcOrderId, session);
    const link = await this.links.ensureForOrder(found.order_id);

    return this.links.formFor(link.token);
  }

  async directSubmit(
    drcOrderId: string,
    session: RtgDrcSession,
    dto: SubmitRatingDto,
    ip: string | null,
  ): Promise<SubmitResult> {
    const found = await this.orderOfDrc(drcOrderId, session);
    const link = await this.links.ensureForOrder(found.order_id);
    const token = await this.links.resolve(link.token);

    return this.submitter.submit(
      {
        order_id: found.order_id,
        source_channel: 'direct_app',
        token_id: token.id,
        customer_id: found.customer_id,
        entered_by: null,
        ip,
      },
      dto,
    );
  }

  /* ---------- the receipt link ---------- */

  async tokenSubmit(
    token: string,
    dto: SubmitRatingDto,
    ip: string | null,
  ): Promise<SubmitResult> {
    const row = await this.links.resolve(token);

    return this.submitter.submit(
      {
        order_id: row.order_id,
        source_channel: row.dispatch_status === 'sent' ? 'sms' : 'invoice_qr',
        token_id: row.id,
        customer_id: null,
        entered_by: null,
        ip,
      },
      dto,
    );
  }
}
