import type { Knex } from 'knex';

/*
 * A7: one history row when the base_price of an item or a combo changes.
 * Runs in the same transaction as the change.
 */
export async function logBasePriceChange(
  trx: Knex,
  input: {
    entityType: 'item' | 'combo';
    id: string;
    oldPrice: string | number;
    newPrice: string | number;
    currency: string | null;
    userId: string | null;
  },
): Promise<void> {
  await trx('mnu_price_history').withSchema('app').insert({
    entity_type: input.entityType,
    item_id: input.id,
    channel: null,
    branch_id: null,
    source: 'base',
    currency_code: input.currency,
    old_price: input.oldPrice,
    new_price: input.newPrice,
    changed_by: input.userId,
  });
}
