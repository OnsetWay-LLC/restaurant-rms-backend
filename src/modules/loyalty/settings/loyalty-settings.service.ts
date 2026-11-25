import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { LOYALTY_APP as APP } from '../loyalty.types';
import type {
  CoreSettings,
  LoyaltySettings,
  RuleSettings,
} from '../loyalty.types';

/*
 * LOY — read side of the program rules. The rules are effective-dated
 * (loy_settings_history): the row in force is the latest one whose
 * effective_from has passed. What is chosen once (balance scope,
 * accounting method) and the gift-card options live in loy_settings.
 */
@Injectable()
export class LoyaltySettingsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* the rules in force at `at` (default now) */
  async current(
    db?: Knex | Knex.Transaction,
    at?: Date,
  ): Promise<LoyaltySettings> {
    const q = db ?? this.db();
    const rule = await q('loy_settings_history')
      .withSchema(APP)
      .where('effective_from', '<=', at ?? q.fn.now())
      .orderBy('effective_from', 'desc')
      .select<RuleSettings[]>('*')
      .first();
    const core = await q('loy_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<CoreSettings[]>('*')
      .first();

    if (!rule || !core) {
      throw new Error('Loyalty settings are not initialised.');
    }

    return { ...rule, ...core };
  }

  /* rules that start later */
  async upcoming(db?: Knex | Knex.Transaction): Promise<RuleSettings[]> {
    const q = db ?? this.db();

    return q('loy_settings_history')
      .withSchema(APP)
      .where('effective_from', '>', q.fn.now())
      .orderBy('effective_from', 'asc')
      .select<RuleSettings[]>('*');
  }

  async history(page: number, limit: number) {
    const base = this.db()('loy_settings_history').withSchema(APP);
    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('id as count');
    const items = await base
      .clone()
      .select<RuleSettings[]>('*')
      .orderBy('effective_from', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  async isBranchEnabled(
    db: Knex | Knex.Transaction,
    branchId: string,
  ): Promise<boolean> {
    const row = await db('loy_branch_programs')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<{ enabled: boolean }[]>('enabled')
      .first();

    return row?.enabled === true;
  }
}
