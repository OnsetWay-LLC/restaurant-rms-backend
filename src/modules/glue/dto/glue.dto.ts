import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

export class UpdateGlueSettingsDto {
  /* issue sales / stock / purchase document numbers from the central numbering settings */
  @IsOptional() @IsBoolean() numbering_central?: boolean;

  /* try the active posting rules (FR-ACC-005) before the fixed mapping keys */
  @IsOptional() @IsBoolean() posting_rules_enabled?: boolean;

  /* tag journal lines with the default cost centre of the account when they are posted */
  @IsOptional() @IsBoolean() auto_cost_center_tagging?: boolean;

  /* revenue / expense lines without an account default take the default cost centre of their branch */
  @IsOptional() @IsBoolean() branch_cost_center_fallback?: boolean;

  /* keep org_cost_centers (N6) and acc_cost_centers (N7) in step */
  @IsOptional() @IsBoolean() cost_center_sync?: boolean;

  /* push delivery-platform ratings into the ratings module */
  @IsOptional() @IsBoolean() rating_sink_enabled?: boolean;

  /* cancel online orders that stay unpaid */
  @IsOptional() @IsBoolean() drc_unpaid_auto_cancel?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(1440)
  drc_unpaid_timeout_minutes?: number;

  /* X1_REMAINING: dine-in order on a table that a booked reservation holds */
  @IsOptional()
  @IsIn(['off', 'warn', 'confirm', 'block'])
  pos_table_hold_mode?: 'off' | 'warn' | 'confirm' | 'block';

  /* a booked reservation holds its table this many minutes ahead of its start */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(240)
  pos_table_hold_minutes?: number;

  /* X1_REMAINING: a blacklisted CRM customer attached to / charged on a POS order */
  @IsOptional() @IsIn(['off', 'warn', 'block']) crm_blacklist_mode?:
    'off' | 'warn' | 'block';

  /* X1_REMAINING: journal entry numbers (acc_journal) from the central numbering settings */
  @IsOptional() @IsBoolean() journal_numbering_central?: boolean;
}

export class SetBranchCostCenterDto {
  @IsUUID()
  cost_center_id!: string;
}
