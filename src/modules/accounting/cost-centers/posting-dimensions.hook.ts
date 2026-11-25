import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { GlueSettingsService } from '../../glue/glue-settings.service';

import { CostCentersRepository } from './cost-centers.repository';

const APP = 'app';

/*
 * Z1_GLUE: cost-centre tagging at posting time. PostingService calls
 * afterEntryInserted(...) right after it wrote the lines of an entry, inside
 * the same transaction, for EVERY flow (sales, purchases, payroll, transfers,
 * vouchers, POS ...). With glue_settings.auto_cost_center_tagging ON it
 * applies the default cost centre of each account (acc_cost_center_defaults),
 * and with branch_cost_center_fallback ON the default cost centre of the
 * line's branch (glue_branch_cost_centers) for the revenue / expense lines
 * that still have none. Never overwrites a tag; the daily N7 job and
 * defaults/apply stay as a safety net.
 */
@Injectable()
export class PostingDimensionsHook {
  constructor(
    private readonly settings: GlueSettingsService,
    private readonly repository: CostCentersRepository,
  ) {}

  async afterEntryInserted(
    trx: Knex.Transaction,
    entryId: string,
    actorUserId: string | null,
  ): Promise<void> {
    const settings = await this.settings.get();

    if (!settings.auto_cost_center_tagging) return;

    await this.repository.applyDefaults(trx, actorUserId, { entryId });

    if (settings.branch_cost_center_fallback) {
      await trx.raw(
        `INSERT INTO ${APP}.acc_line_dimensions (line_id, entry_id, cost_center_id, source, updated_by)
         SELECT l.id, l.entry_id, g.cost_center_id, 'default', ?::uuid
           FROM ${APP}.acc_journal_lines l
           JOIN ${APP}.acc_accounts a ON a.id = l.account_id AND a.account_type IN ('revenue', 'expense')
           JOIN ${APP}.glue_branch_cost_centers g ON g.branch_id = l.branch_id
           JOIN ${APP}.acc_cost_centers cc ON cc.id = g.cost_center_id AND cc.status = 'active'
          WHERE l.entry_id = ?
         ON CONFLICT (line_id) DO NOTHING`,
        [actorUserId, entryId],
      );
    }
  }
}
