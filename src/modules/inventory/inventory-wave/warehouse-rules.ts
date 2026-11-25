import {
  ForbiddenException,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

const APP_SCHEMA = 'app';
const logger = new Logger('WarehouseRules');

export interface WarehouseRuleInput {
  warehouseId: string;
  itemId: string;
  /* decimal string, + in / - out */
  qtySigned: string;
  actorUserId: string;
  /* FR-WHS-006 — only user-driven movements check the access grants */
  enforceAccess: boolean;
  isReversal: boolean;
}

interface GrantRow {
  user_id: string;
  access_level: 'view' | 'operate';
}

interface WarehouseRuleRow {
  allowed_items_mode: 'off' | 'warn' | 'strict';
}

/*
 * FR-WHS-003 / FR-WHS-006 — called by the stock movement posting, inside
 * its transaction, for every non-system warehouse.
 *
 *  - Access grants: a warehouse with at least one valid grant is
 *    restricted to the users granted 'operate'. No grants = no change.
 *  - Allowed items: mode 'strict' refuses stock coming IN for an item
 *    that is not on the list; 'warn' only logs it; 'off' (default) does
 *    nothing. Reversals are never blocked.
 */
export async function assertWarehouseRules(
  trx: Knex.Transaction,
  input: WarehouseRuleInput,
): Promise<void> {
  if (input.enforceAccess) {
    const grants = await trx('whs_access_grants')
      .withSchema(APP_SCHEMA)
      .where({ warehouse_id: input.warehouseId })
      .andWhere((builder) => {
        void builder
          .whereNull('expires_at')
          .orWhere('expires_at', '>', trx.fn.now());
      })
      .select<GrantRow[]>('user_id', 'access_level');

    if (
      grants.length > 0 &&
      !grants.some(
        (grant) =>
          grant.user_id === input.actorUserId &&
          grant.access_level === 'operate',
      )
    ) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'WAREHOUSE_ACCESS_DENIED',
        message: 'You do not have access to operate this warehouse.',
        warehouse_id: input.warehouseId,
      });
    }
  }

  if (input.isReversal || !new Decimal(input.qtySigned).gt(0)) {
    return;
  }

  const warehouse = await trx('warehouses')
    .withSchema(APP_SCHEMA)
    .where({ id: input.warehouseId })
    .first<WarehouseRuleRow | undefined>('allowed_items_mode');

  if (!warehouse || warehouse.allowed_items_mode === 'off') {
    return;
  }

  const allowed = await trx('whs_allowed_items')
    .withSchema(APP_SCHEMA)
    .where({ warehouse_id: input.warehouseId, item_id: input.itemId })
    .first<{ item_id: string } | undefined>('item_id');

  if (allowed) {
    return;
  }

  if (warehouse.allowed_items_mode === 'strict') {
    throw new UnprocessableEntityException({
      code: 'ITEM_NOT_ALLOWED_IN_WAREHOUSE',
      message: 'This item is not on the allowed list of the warehouse.',
      warehouse_id: input.warehouseId,
      item_id: input.itemId,
    });
  }

  logger.warn(
    `Item ${input.itemId} received in warehouse ${input.warehouseId} outside its allowed list.`,
  );
}

/*
 * BR-WHS-12 — false when the warehouse forbids negative stock.
 */
export async function warehouseAllowsNegative(
  trx: Knex.Transaction,
  warehouseId: string,
): Promise<boolean> {
  const row = await trx('warehouses')
    .withSchema(APP_SCHEMA)
    .where({ id: warehouseId })
    .first<{ allow_negative_stock: boolean } | undefined>(
      'allow_negative_stock',
    );

  return row?.allow_negative_stock ?? true;
}
