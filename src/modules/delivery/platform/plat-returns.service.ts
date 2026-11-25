import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { StockMovementsService } from '../../inventory/stock-movements/stock-movements.service';
import { first, many, S } from '../delivery.db';
import { fail } from '../ops/ops.common';

import type { StockReturnDto } from './dto/plat.dto';

interface OrderLite {
  id: string;
  branch_id: string;
  external_order_id: string;
  status: string;
  stock_effect: string;
  post_delivery_dispute: boolean;
}

export interface StockReturnResult {
  platform_order_id: string;
  disposition: 'resellable' | 'waste';
  movements_reversed: number;
  stock_effect: string;
}

/*
 * Stock of a cancelled / returned platform order. D1 already puts the food
 * back when the order is cancelled before cooking. When a cooked or
 * picked-up order comes back (platform cancel, customer refusal) a person
 * inspects it and decides here: resellable (stock movements are reversed)
 * or waste (the issue stays; only the decision is recorded). Once per order.
 */
@Injectable()
export class PlatReturnsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly stock: StockMovementsService,
  ) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  async returnStock(
    orderId: string,
    dto: StockReturnDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<StockReturnResult> {
    return this.db.transaction(async (trx) => {
      const order = await first<OrderLite>(
        trx
          .from(`${S}.dlv_platform_orders`)
          .select(
            'id',
            'branch_id',
            'external_order_id',
            'status',
            'stock_effect',
            'post_delivery_dispute',
          )
          .where({ id: orderId })
          .forUpdate(),
      );

      if (!order) {
        throw new NotFoundException({
          code: 'DLV_PLATFORM_ORDER_NOT_FOUND',
          message: 'Platform order was not found.',
        });
      }

      assertBranchInScope(scope, order.branch_id);

      if (order.status !== 'cancelled' && !order.post_delivery_dispute) {
        fail(
          'DLV_PLAT_RETURN_NOT_ALLOWED',
          'Only a cancelled order (or a delivered one in dispute) can be returned to stock.',
          {
            status: order.status,
          },
        );
      }

      if (order.stock_effect !== 'kept_as_waste') {
        fail(
          'DLV_PLAT_NOTHING_TO_RETURN',
          'There is no kept-as-waste stock on this order.',
          {
            stock_effect: order.stock_effect,
          },
        );
      }

      const done = await first<{ id: string }>(
        trx
          .from(`${S}.dlvp_stock_returns`)
          .select('id')
          .where({ platform_order_id: orderId }),
      );

      if (done) {
        throw new ConflictException({
          code: 'DLV_PLAT_ALREADY_RETURNED',
          message: 'The stock decision of this order was already recorded.',
        });
      }

      let reversed = 0;

      if (dto.disposition === 'resellable') {
        const links = await many<{ id: string; movement_id: string }>(
          trx
            .from(`${S}.dlv_platform_order_stock`)
            .select('id', 'movement_id')
            .where({ order_id: orderId })
            .whereNull('reversed_at'),
        );

        for (const link of links) {
          const reversal = await this.stock.postInternalReversal(
            trx,
            link.movement_id,
            `Returned platform order ${order.external_order_id}: ${dto.reason}`.slice(
              0,
              500,
            ),
            user.claims.sub,
          );

          await trx('dlv_platform_order_stock')
            .withSchema(S)
            .where({ id: link.id })
            .update({
              reversed_movement_id: reversal[0]?.id ?? null,
              reversed_at: new Date(),
            });
          reversed += 1;
        }

        await trx('dlv_platform_orders')
          .withSchema(S)
          .where({ id: orderId })
          .update({ stock_effect: 'returned', updated_at: new Date() });
      }

      await trx('dlvp_stock_returns').withSchema(S).insert({
        platform_order_id: orderId,
        disposition: dto.disposition,
        reason: dto.reason,
        movements: reversed,
        created_by: user.claims.sub,
      });

      return {
        platform_order_id: orderId,
        disposition: dto.disposition,
        movements_reversed: reversed,
        stock_effect:
          dto.disposition === 'resellable' ? 'returned' : 'kept_as_waste',
      };
    });
  }
}
