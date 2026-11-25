import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { APP } from '../sales.constants';

import { SalAuditService } from './sal-audit.service';

export interface SalSettingsRow {
  id: number;
  default_payment_terms_days: number;
  credit_warning_threshold_pct: string;
  due_soon_days: number;
  invoice_approval_required: boolean;
  default_revenue_key: string;
  tax_channel: string;
  price_discount_approval_pct: string;
  /* cost of free goods: cogs | promotion_expense (accountant's choice) */
  free_goods_cost_account: string;
  override_valid_hours: number;
  max_active_customers: number | null;
  max_monthly_invoices: number | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export type SalSettingsPatch = Partial<
  Pick<
    SalSettingsRow,
    | 'default_payment_terms_days'
    | 'due_soon_days'
    | 'invoice_approval_required'
    | 'default_revenue_key'
    | 'tax_channel'
    | 'override_valid_hours'
    | 'max_active_customers'
    | 'max_monthly_invoices'
    | 'free_goods_cost_account'
  > & {
    credit_warning_threshold_pct: number;
    price_discount_approval_pct: number;
  }
>;

/* SAL settings: a single row (id = 1) */
@Injectable()
export class SalSettingsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: SalAuditService,
  ) {}

  async get(db?: Knex | Knex.Transaction): Promise<SalSettingsRow> {
    const connection = db ?? this.databaseService.getConnection();
    const row = await connection('sal_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<SalSettingsRow[]>('*')
      .first();

    return row as SalSettingsRow;
  }

  async update(
    patch: SalSettingsPatch,
    user: AuthenticatedUserContext,
  ): Promise<SalSettingsRow> {
    const before = await this.get();
    const values: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) values[key] = value;
    }

    await this.databaseService.getConnection().transaction(async (trx) => {
      await trx('sal_settings')
        .withSchema(APP)
        .where({ id: 1 })
        .update({
          ...values,
          updated_at: trx.fn.now(),
          updated_by: user.claims.sub,
        });
      await this.audit.record(
        {
          customerId: null,
          entityType: 'sal_settings',
          eventType: 'settings_changed',
          before,
          after: values,
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    return this.get();
  }
}
