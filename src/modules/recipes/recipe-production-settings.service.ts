import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { RecipeProductionOrdersRepository } from './recipe-production-orders.repository';
import type { EffectiveProductionSettings } from './recipe-production-orders.types';

type Db = Knex | Knex.Transaction;

/*
 * Q2 - the production settings every stock-out path reads: the pick
 * strategy (FEFO when nothing is set) and whether a pick needs the PIN.
 * A branch value wins over the restaurant value.
 */
@Injectable()
export class RecipeProductionSettingsService {
  constructor(private readonly repository: RecipeProductionOrdersRepository) {}

  async effective(
    db: Db,
    branchId: string | null,
  ): Promise<EffectiveProductionSettings> {
    const settings = await this.repository.settingsFor(db, branchId);

    return {
      pick_strategy: settings.effective_pick_strategy,
      require_pick_pin: settings.effective_require_pick_pin,
    };
  }
}
