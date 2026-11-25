import { Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type { UpdateGlueSettingsDto } from './dto/glue.dto';
import { APP } from './glue.constants';

export interface GlueSettings {
  numbering_central: boolean;
  posting_rules_enabled: boolean;
  auto_cost_center_tagging: boolean;
  branch_cost_center_fallback: boolean;
  cost_center_sync: boolean;
  rating_sink_enabled: boolean;
  drc_unpaid_auto_cancel: boolean;
  drc_unpaid_timeout_minutes: number;
  /* X1_REMAINING: dine-in order on a table a booked reservation holds: off | warn | confirm | block */
  pos_table_hold_mode: HoldMode;
  pos_table_hold_minutes: number;
  /* X1_REMAINING: a blacklisted CRM customer on a POS order / payment: off | warn | block */
  crm_blacklist_mode: BlacklistMode;
  /* X1_REMAINING: journal entry numbers come from the central numbering settings */
  journal_numbering_central: boolean;
  updated_at: Date | null;
}

export type HoldMode = 'off' | 'warn' | 'confirm' | 'block';
export type BlacklistMode = 'off' | 'warn' | 'block';

export const GLUE_DEFAULTS: GlueSettings = {
  numbering_central: true,
  posting_rules_enabled: false,
  auto_cost_center_tagging: true,
  branch_cost_center_fallback: false,
  cost_center_sync: true,
  rating_sink_enabled: true,
  drc_unpaid_auto_cancel: true,
  drc_unpaid_timeout_minutes: 30,
  pos_table_hold_mode: 'warn',
  pos_table_hold_minutes: 30,
  crm_blacklist_mode: 'block',
  journal_numbering_central: true,
  updated_at: null,
};

const COLUMNS = [
  'numbering_central',
  'posting_rules_enabled',
  'auto_cost_center_tagging',
  'branch_cost_center_fallback',
  'cost_center_sync',
  'rating_sink_enabled',
  'drc_unpaid_auto_cancel',
  'drc_unpaid_timeout_minutes',
  'pos_table_hold_mode',
  'pos_table_hold_minutes',
  'crm_blacklist_mode',
  'journal_numbering_central',
  'updated_at',
];

const CACHE_MS = 5_000;

/*
 * Z1_GLUE: the one settings row of the wiring. Read on the default connection
 * (never inside the caller's transaction, so a missing table can never abort
 * a posting) and cached for a few seconds. If the row cannot be read the
 * defaults apply and a warning is logged.
 */
@Injectable()
export class GlueSettingsService {
  private readonly logger = new Logger(GlueSettingsService.name);
  private cache: { value: GlueSettings; at: number } | null = null;

  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async get(fresh = false): Promise<GlueSettings> {
    const now = Date.now();

    if (!fresh && this.cache && now - this.cache.at < CACHE_MS)
      return this.cache.value;

    try {
      const row = await this.db()('glue_settings')
        .withSchema(APP)
        .where({ id: 1 })
        .select<GlueSettings[]>(COLUMNS)
        .first();
      const value = row ?? GLUE_DEFAULTS;

      this.cache = { value, at: now };

      return value;
    } catch (error) {
      this.logger.warn(
        `glue_settings could not be read, defaults apply: ${error instanceof Error ? error.message : 'unknown'}`,
      );

      return GLUE_DEFAULTS;
    }
  }

  async update(
    dto: UpdateGlueSettingsDto,
    userId: string,
  ): Promise<GlueSettings> {
    const patch: Record<string, boolean | number | string> = {};

    for (const [key, value] of Object.entries(dto)) {
      if (
        typeof value === 'boolean' ||
        typeof value === 'number' ||
        typeof value === 'string'
      )
        patch[key] = value;
    }

    if (Object.keys(patch).length > 0) {
      await this.db()('glue_settings')
        .withSchema(APP)
        .where({ id: 1 })
        .update({ ...patch, updated_by: userId, updated_at: new Date() });
    }

    /* X1_REMAINING: the numbering screen shows acc_journal as wired only while both switches are on */
    if (
      patch.journal_numbering_central !== undefined ||
      patch.numbering_central !== undefined
    ) {
      await this.db().raw(
        `UPDATE ${APP}.doc_numbering_settings
            SET wired = (SELECT numbering_central AND journal_numbering_central FROM ${APP}.glue_settings WHERE id = 1)
          WHERE doc_type = 'acc_journal'`,
      );
    }

    this.cache = null;

    return this.get(true);
  }
}
