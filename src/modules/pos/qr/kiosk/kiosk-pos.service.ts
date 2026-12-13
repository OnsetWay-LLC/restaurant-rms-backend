import { ConflictException, HttpException, Injectable } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../../auth/authenticated-user.types';
import { AuthorizationContextService } from '../../../../auth/authorization/authorization-context.service';
import type { DataScope } from '../../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../../database/database.service';
import { OrderKitchenService } from '../../orders/order-kitchen.service';
import { OrdersService } from '../../orders/orders.service';
import { PaymentsService } from '../../orders/payments.service';
import { APP } from '../qr.constants';
import type { QrSettingsRow } from '../qr.types';

import type { KioskLineDto } from './dto/kiosk.dto';

export interface KioskActor {
  terminalId: string;
  userId: string;
}

export interface KioskPosOrder {
  id: string;
  daily_no: number;
  amount: string;
  currency_code: string;
}

interface PosOrderState {
  status: string;
  daily_no: number;
}

interface TotalsLite {
  grand_total?: string;
  currency_code?: string;
}

/* E3: tell the kiosk WHICH line of the cart failed to build */
function withLineIndex(error: unknown, line: number): unknown {
  if (!(error instanceof HttpException)) return error;

  const body = error.getResponse();

  if (
    typeof body !== 'object' ||
    body === null ||
    !['MNU_BUILDER_INVALID', 'MNU_COMBO_INVALID'].includes(
      String((body as { code?: unknown }).code),
    )
  ) {
    return error;
  }

  return new HttpException({ ...body, line }, error.getStatus());
}

interface Acting {
  user: AuthenticatedUserContext;
  scope: DataScope;
}

/*
 * The kiosk -> POS hand-over. It works exactly like the online-orders bridge
 * (DrcPosBridgeService): the order is created as a configured service employee
 * on a configured POS terminal that has an open shift and cash session, through
 * the normal OrdersService so every POS rule applies (price, availability,
 * modifiers, tax, promotions, kitchen, stock).
 */
@Injectable()
export class KioskPosService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly authContext: AuthorizationContextService,
    private readonly orders: OrdersService,
    private readonly kitchen: OrderKitchenService,
    private readonly payments: PaymentsService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /*
   * Who creates the kiosk orders and on which terminal:
   * qr_settings.kiosk_* -> the online-orders pair (drc_branch_settings) ->
   * the QR direct-mode employee / the kiosk terminal itself.
   */
  async resolveActor(
    branchId: string,
    kioskTerminalId: string,
    settings: QrSettingsRow,
  ): Promise<KioskActor> {
    const drc = await this.db()('drc_branch_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<{ pos_terminal_id: string | null; pos_user_id: string | null }[]>(
        'pos_terminal_id',
        'pos_user_id',
      )
      .first();
    const terminalId =
      settings.kiosk_pos_terminal_id ?? drc?.pos_terminal_id ?? kioskTerminalId;
    const userId =
      settings.kiosk_user_id ?? drc?.pos_user_id ?? settings.direct_user_id;

    if (!userId) {
      throw new ConflictException({
        code: 'KIOSK_NOT_CONFIGURED',
        message:
          'The kiosk has no service employee: set kiosk_user_id in the QR settings of the branch.',
      });
    }

    return { terminalId, userId };
  }

  private async acting(userId: string): Promise<Acting> {
    const authorization = await this.authContext.getContext(userId);
    /* the POS services read only claims.sub and authorization from the user context */
    const user = {
      claims: { sub: userId },
      authorization,
    } as unknown as AuthenticatedUserContext;
    const scope: DataScope = {
      all_branches: authorization.has_tenant_scope,
      branch_ids: authorization.allowed_branches,
      excluded_branch_ids: [],
    };

    return { user, scope };
  }

  /* creates + fills + confirms the POS order; a half-built order is cancelled again */
  async createOrder(
    actor: KioskActor,
    input: {
      orderType: 'dine_in' | 'takeaway';
      notes: string;
      clientId: string;
      lines: KioskLineDto[];
    },
  ): Promise<KioskPosOrder> {
    const { user, scope } = await this.acting(actor.userId);
    const created = await this.orders.create(
      {
        terminal_id: actor.terminalId,
        order_type: input.orderType,
        notes: input.notes.slice(0, 500),
        client_generated_id: input.clientId.slice(0, 64),
      },
      user,
      scope,
    );
    const id = created.id;

    try {
      for (const [index, line] of input.lines.entries()) {
        try {
          await this.orders.addLine(
            id,
            {
              item_id: line.item_id,
              quantity: line.quantity,
              modifiers: line.modifiers,
              builder: line.builder,
              combo_id: line.combo_id,
              combo: line.combo,
            },
            user,
            scope,
          );
        } catch (error) {
          throw withLineIndex(error, index);
        }
      }

      await this.orders.confirm(id, user, scope);
    } catch (error) {
      await this.cancelQuietly(id, actor, 'kiosk order could not be completed');

      throw error;
    }

    await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id })
      .update({ source_channel: 'kiosk' });

    const view = await this.orders.get(id, user, scope);
    const totals = view.totals as unknown as TotalsLite | null;

    if (!totals?.grand_total) {
      await this.cancelQuietly(id, actor, 'kiosk order has no total');

      throw new ConflictException({
        code: 'KIOSK_ORDER_NO_TOTAL',
        message: 'The order total could not be calculated.',
      });
    }

    return {
      id,
      daily_no: view.daily_no,
      amount: totals.grand_total,
      currency_code: totals.currency_code ?? view.currency_code,
    };
  }

  async sendToKitchen(posOrderId: string, actor: KioskActor): Promise<void> {
    const { user, scope } = await this.acting(actor.userId);

    await this.kitchen.send(posOrderId, {}, user, scope);
  }

  /* the card was approved by the terminal: record it as a card payment (idempotent by client id) */
  async recordCardPayment(
    posOrderId: string,
    actor: KioskActor,
    input: { amount: string; reference: string; clientId: string },
  ): Promise<void> {
    const { user, scope } = await this.acting(actor.userId);

    await this.payments.pay(
      posOrderId,
      {
        terminal_id: actor.terminalId,
        method: 'card',
        amount: Number(input.amount),
        reference: input.reference.slice(0, 100),
        client_generated_id: input.clientId.slice(0, 64),
      },
      user,
      scope,
    );
  }

  async cancelOrder(
    posOrderId: string,
    actor: KioskActor,
    reason: string,
  ): Promise<void> {
    const { user, scope } = await this.acting(actor.userId);

    await this.orders.cancel(
      posOrderId,
      { reason: reason.slice(0, 300) },
      user,
      scope,
    );
  }

  async cancelQuietly(
    posOrderId: string,
    actor: KioskActor,
    reason: string,
  ): Promise<boolean> {
    try {
      await this.cancelOrder(posOrderId, actor, reason);

      return true;
    } catch {
      return false;
    }
  }

  async state(posOrderId: string): Promise<PosOrderState | undefined> {
    return this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: posOrderId })
      .select<PosOrderState[]>('status', 'daily_no')
      .first();
  }
}
