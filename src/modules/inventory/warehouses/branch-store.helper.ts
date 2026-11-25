import { randomUUID } from 'crypto';

import type { Knex } from 'knex';

const APP = 'app';

/*
 * Branch store (ستور الفرع). Created inside the branch-creation
 * transaction. BRANCH_STORE_AUTO=false switches the automatic
 * creation off (e.g. once it is tied to the subscription).
 */
export function isBranchStoreAuto(): boolean {
  return (process.env.BRANCH_STORE_AUTO ?? 'true').toLowerCase() !== 'false';
}

export async function createBranchStore(
  trx: Knex.Transaction,
  input: {
    restaurantProfileId: string;
    branchId: string;
    branchCode: string;
    branchName: string;
  },
): Promise<void> {
  const id = randomUUID();

  await trx('warehouses')
    .withSchema(APP)
    .insert({
      id,
      restaurant_profile_id: input.restaurantProfileId,
      branch_id: input.branchId,
      code: `STORE-${input.branchCode}`.slice(0, 30),
      name: `ستور ${input.branchName}`.slice(0, 150),
      warehouse_type: 'store',
      storage_kind: 'general',
      costing_method: 'weighted_average',
      status: 'active',
      is_active: true,
    });

  await trx('whs_locations').withSchema(APP).insert({
    id: randomUUID(),
    warehouse_id: id,
    code: 'MAIN',
    name: 'الرف الرئيسي',
    is_active: true,
  });
}
