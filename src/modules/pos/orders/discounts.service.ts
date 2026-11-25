import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { AuthorizationContextService } from '../../../auth/authorization/authorization-context.service';
import { PosAuthService } from '../auth/pos-auth.service';
import { TerminalsService } from '../terminals/terminals.service';

import { recalcDiscounts } from './discount-calc';
import { DiscountPolicyService } from './discount-policy.service';
import type { ApplyCompDto, ApplyDiscountDto } from './dto/discount.dto';
import { OrderEventsService } from './order-events.service';
import { assertStillUndoable, eventPayload } from './order-undo';
import { OrdersService } from './orders.service';
import { PosPromotionsService } from './pos-promotions.service';
import type { OrderDiscountRow, OrderRow } from './orders.types';

const APP = 'app';

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

interface Approval {
  user_id: string;
  approval_channel: 'pin' | 'remote' | null;
  max_discount_percent: number | null;
  comp_daily_limit: number | null;
}

/*
 * B2 discount caps by role, B3 comp limit by amount, B1 discount before
 * tax (the line discount is what the tax engine receives), B18 discounts
 * add up. A request above the caller's cap needs a PIN of someone whose own
 * cap covers it.
 */
@Injectable()
export class DiscountsService {
  constructor(
    private readonly orders: OrdersService,
    private readonly policy: DiscountPolicyService,
    private readonly events: OrderEventsService,
    private readonly posAuth: PosAuthService,
    private readonly terminals: TerminalsService,
    private readonly authorization: AuthorizationContextService,
    private readonly promotions: PosPromotionsService,
  ) {}

  private async approver(
    order: OrderRow,
    permission: string,
    pin: string,
    userId: string | null,
    scope: DataScope,
    ip: string | null,
  ): Promise<Approval> {
    const terminal = await this.terminals.get(order.terminal_id, scope);
    const approver = await this.posAuth.verifyApprover(
      terminal,
      pin,
      permission,
      userId,
      ip,
    );
    const context = await this.authorization.getContext(approver.id);
    const limits = await this.policy.effective(
      context.assignments,
      order.branch_id,
    );

    return {
      user_id: approver.id,
      approval_channel: approver.approval_channel,
      ...limits,
    };
  }

  private async targets(
    trx: Knex.Transaction,
    order: OrderRow,
    lineId: string | undefined,
  ): Promise<string[]> {
    const lines = await trx('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: order.id, status: 'active' })
      .select<{ id: string }[]>('id');

    if (lineId) {
      if (!lines.some((l) => l.id === lineId)) {
        throw new NotFoundException({
          code: 'POS_LINE_NOT_FOUND',
          message: 'The line was not found on this order.',
        });
      }

      return [lineId];
    }

    if (lines.length === 0) {
      throw new UnprocessableEntityException({
        code: 'POS_ORDER_EMPTY',
        message: 'The order has no items.',
      });
    }

    return lines.map((l) => l.id);
  }

  /* total discount of the targeted lines as a share of their value */
  private async effectivePercent(
    trx: Knex.Transaction,
    lineIds: string[],
  ): Promise<number> {
    const rows = await trx('pos_order_lines')
      .withSchema(APP)
      .whereIn('id', lineIds)
      .select<
        {
          quantity: string;
          unit_price: string;
          modifiers_total: string;
          discount_amount: string;
        }[]
      >('quantity', 'unit_price', 'modifiers_total', 'discount_amount');
    const manual = await trx('pos_order_discount_lines as dl')
      .withSchema(APP)
      .join('pos_order_discounts as d', 'd.id', 'dl.discount_id')
      .whereIn('dl.line_id', lineIds)
      .where('d.status', 'active')
      .whereIn('d.source', ['manual', 'promotion'])
      .sum<{ sum: string | null }>('dl.amount as sum')
      .first();
    const gross = rows.reduce(
      (sum, r) =>
        sum +
        (Number(r.unit_price) + Number(r.modifiers_total)) * Number(r.quantity),
      0,
    );

    return gross === 0 ? 0 : (Number(manual?.sum ?? 0) / gross) * 100;
  }

  /* value of the targeted lines before any discount (for the PRM guard) */
  private async targetGross(
    trx: Knex.Transaction,
    lineIds: string[],
  ): Promise<number> {
    const rows = await trx('pos_order_lines')
      .withSchema(APP)
      .whereIn('id', lineIds)
      .select<
        { quantity: string; unit_price: string; modifiers_total: string }[]
      >('quantity', 'unit_price', 'modifiers_total');

    return rows.reduce(
      (sum, r) =>
        sum +
        (Number(r.unit_price) + Number(r.modifiers_total)) * Number(r.quantity),
      0,
    );
  }

  async apply(
    orderId: string,
    dto: ApplyDiscountDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null,
  ) {
    return this.orders.mutateOrder(orderId, user, scope, async (trx, order) => {
      const lineIds = await this.targets(trx, order, dto.line_id);
      const own = await this.policy.effective(
        user.authorization.assignments,
        order.branch_id,
      );

      if (
        !hasPermissionForBranch(
          user.authorization.assignments,
          'pos.discount.apply',
          order.branch_id,
        )
      ) {
        throw new ForbiddenException({
          code: 'PERMISSION_DENIED',
          message: 'You cannot give discounts in this branch.',
        });
      }

      /* PRM: a promotion may block manual discounts or cap the total */
      const gross = await this.targetGross(trx, lineIds);

      /* P1: a manual discount can never exceed 100% or the value it applies to */
      if (dto.kind === 'percent' && dto.value > 100) {
        throw new UnprocessableEntityException({
          code: 'POS_DISCOUNT_PERCENT_INVALID',
          message: 'A percent discount cannot be more than 100.',
        });
      }

      if (dto.kind === 'amount' && round3(dto.value) > round3(gross)) {
        throw new UnprocessableEntityException({
          code: 'POS_DISCOUNT_EXCEEDS_TOTAL',
          message:
            'The discount is more than the value of the discounted items.',
          max_amount: round3(gross).toFixed(3),
        });
      }

      const requested =
        dto.kind === 'percent' ? (gross * dto.value) / 100 : dto.value;
      const guard = await this.promotions.assertManual(
        trx,
        order.id,
        round3(Math.min(requested, gross)).toFixed(3),
      );
      const [created] = await trx('pos_order_discounts')
        .withSchema(APP)
        .insert({
          order_id: order.id,
          line_id: dto.line_id ?? null,
          source: 'manual',
          kind: dto.kind,
          value: dto.value,
          reason_code: dto.reason_code ?? null,
          reason: dto.reason ?? null,
          requested_by: user.claims.sub,
        })
        .returning<OrderDiscountRow[]>('*');

      await recalcDiscounts(trx, order.id, this.promotions);

      const percent = round3(await this.effectivePercent(trx, lineIds));
      let approvedBy: string | null = null;
      let approvalChannel: 'pin' | 'remote' | null = null;

      if (
        !guard.requires_approval &&
        (own.max_discount_percent === null ||
          percent <= own.max_discount_percent)
      ) {
        approvedBy = null;
      } else if (!dto.approver_pin) {
        throw new ForbiddenException({
          code: 'DISCOUNT_APPROVAL_REQUIRED',
          message: guard.requires_approval
            ? 'A promotion is applied; a manual discount needs a manager PIN.'
            : 'This discount is above your limit; a manager PIN is needed.',
          discount_percent: percent,
          your_limit_percent: own.max_discount_percent,
          promotion_applied: guard.requires_approval,
        });
      } else {
        const approval = await this.approver(
          order,
          'pos.discount.approve',
          dto.approver_pin,
          dto.approver_user_id ?? null,
          scope,
          ip,
        );

        if (
          approval.max_discount_percent !== null &&
          percent > approval.max_discount_percent
        ) {
          throw new ForbiddenException({
            code: 'DISCOUNT_ABOVE_APPROVER_LIMIT',
            message: 'The approver limit does not cover this discount.',
            discount_percent: percent,
            approver_limit_percent: approval.max_discount_percent,
          });
        }

        approvedBy = approval.user_id;
        approvalChannel = approval.approval_channel;
      }

      await trx('pos_order_discounts')
        .withSchema(APP)
        .where({ id: created.id })
        .update({ approved_by: approvedBy });
      await this.events.append(
        trx,
        order.id,
        'discount_applied',
        user.claims.sub,
        {
          discount_id: created.id,
          kind: dto.kind,
          value: dto.value,
          percent,
          line_id: dto.line_id ?? null,
          approved_by: approvedBy,
          approval_channel: approvalChannel,
        },
        {
          reason: dto.reason ?? dto.reason_code ?? null,
          lineId: dto.line_id ?? null,
        },
      );
    });
  }

  /* hospitality: a 100% discount whose value counts against a daily limit */
  async comp(
    orderId: string,
    dto: ApplyCompDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null,
  ) {
    return this.orders.mutateOrder(orderId, user, scope, async (trx, order) => {
      const assignments = user.authorization.assignments;

      if (
        !hasPermissionForBranch(assignments, 'pos.comp.apply', order.branch_id)
      ) {
        throw new ForbiddenException({
          code: 'PERMISSION_DENIED',
          message: 'You cannot give comps in this branch.',
        });
      }

      const compLines = await this.targets(trx, order, dto.line_id);
      const compGross = await this.targetGross(trx, compLines);

      await this.promotions.assertManual(
        trx,
        order.id,
        round3(compGross).toFixed(3),
      );

      let authorizer: Approval;

      if (
        hasPermissionForBranch(assignments, 'pos.comp.approve', order.branch_id)
      ) {
        const own = await this.policy.effective(assignments, order.branch_id);

        authorizer = {
          user_id: user.claims.sub,
          approval_channel: null,
          ...own,
        };
      } else if (!dto.approver_pin) {
        throw new ForbiddenException({
          code: 'COMP_APPROVAL_REQUIRED',
          message: 'A comp needs a manager PIN.',
        });
      } else {
        authorizer = await this.approver(
          order,
          'pos.comp.approve',
          dto.approver_pin,
          dto.approver_user_id ?? null,
          scope,
          ip,
        );
      }

      const [created] = await trx('pos_order_discounts')
        .withSchema(APP)
        .insert({
          order_id: order.id,
          line_id: dto.line_id ?? null,
          source: 'comp',
          kind: 'percent',
          value: 100,
          reason_code: dto.reason_code,
          reason: dto.reason,
          requested_by: user.claims.sub,
          approved_by: authorizer.user_id,
        })
        .returning<OrderDiscountRow[]>('*');

      await recalcDiscounts(trx, order.id, this.promotions);

      const fresh = await trx('pos_order_discounts')
        .withSchema(APP)
        .where({ id: created.id })
        .select<{ amount: string }[]>('amount')
        .first();
      const amount = Number(fresh?.amount ?? 0);

      if (authorizer.comp_daily_limit !== null) {
        const used = await trx('pos_order_discounts as d')
          .withSchema(APP)
          .join('pos_orders as o', 'o.id', 'd.order_id')
          .where({
            'd.source': 'comp',
            'd.status': 'active',
            'o.responsible_user_id': order.responsible_user_id,
            'o.branch_id': order.branch_id,
            'o.business_date': order.business_date,
          })
          .whereNot('d.id', created.id)
          .sum<{ sum: string | null }>('d.amount as sum')
          .first();
        const total = round3(Number(used?.sum ?? 0) + amount);

        if (total > authorizer.comp_daily_limit) {
          throw new UnprocessableEntityException({
            code: 'COMP_DAILY_LIMIT_EXCEEDED',
            message:
              'This comp is over the daily limit of the waiter (B3: the limit counts per waiter).',
            daily_limit: authorizer.comp_daily_limit,
            already_given: round3(Number(used?.sum ?? 0)),
            this_comp: amount,
          });
        }
      }

      await this.events.append(
        trx,
        order.id,
        'comp_applied',
        user.claims.sub,
        {
          discount_id: created.id,
          amount,
          line_id: dto.line_id ?? null,
          approved_by: authorizer.user_id,
          approval_channel: authorizer.approval_channel,
        },
        {
          reason: `${dto.reason_code}: ${dto.reason}`,
          lineId: dto.line_id ?? null,
        },
      );
    });
  }

  /* taking a discount off only raises the bill, so no approval is needed */
  async remove(
    orderId: string,
    discountId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    undoSeq?: number,
  ) {
    return this.orders.mutateOrder(orderId, user, scope, async (trx, order) => {
      assertBranchInScope(scope, order.branch_id);

      /* B9: an undo is only valid while its event is still the last one */
      const undone =
        undoSeq === undefined
          ? null
          : await assertStillUndoable(trx, order.id, user.claims.sub, undoSeq);

      const discount = await trx('pos_order_discounts')
        .withSchema(APP)
        .where({ id: discountId, order_id: order.id, status: 'active' })
        .forUpdate()
        .select<OrderDiscountRow[]>('*')
        .first();

      if (!discount) {
        throw new NotFoundException({
          code: 'POS_DISCOUNT_NOT_FOUND',
          message: 'The discount was not found on this order.',
        });
      }

      await trx('pos_order_discounts')
        .withSchema(APP)
        .where({ id: discountId })
        .update({
          status: 'removed',
          removed_by: user.claims.sub,
          removed_at: new Date(),
        });
      await this.events.append(
        trx,
        order.id,
        'discount_removed',
        user.claims.sub,
        {
          discount_id: discountId,
          source: discount.source,
          amount: discount.amount,
        },
        { lineId: discount.line_id },
      );

      if (undone) {
        if (eventPayload(undone).discount_id !== discountId) {
          throw new UnprocessableEntityException({
            code: 'POS_UNDO_NOT_ALLOWED',
            message: 'The last operation is not this discount.',
          });
        }

        await this.events.append(
          trx,
          order.id,
          'operation_undone',
          user.claims.sub,
          {
            undone_seq: undone.seq,
            undone_type: undone.event_type,
            discount_id: discountId,
          },
        );
      }
    });
  }
}
