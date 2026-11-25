import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { PageQueryDto } from '../common/sal-paging';
import { REVENUE_KEYS, TAX_CHANNEL_VALUES } from '../sales.constants';

export class ListAlertsQueryDto extends PageQueryDto {
  /* default: only the open ones */
  @IsOptional()
  @Transform(
    ({ value }: { value: unknown }) => value !== 'false' && value !== false,
  )
  @IsBoolean()
  open_only?: boolean;

  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsUUID()
  assigned_user_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  alert_type?: string;
}

export class UpdateSettingsDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  default_payment_terms_days?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(1)
  @Max(100)
  credit_warning_threshold_pct?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(60)
  due_soon_days?: number;

  @IsOptional()
  @IsBoolean()
  invoice_approval_required?: boolean;

  @IsOptional()
  @IsIn(REVENUE_KEYS)
  default_revenue_key?: (typeof REVENUE_KEYS)[number];

  @IsOptional()
  @IsIn(TAX_CHANNEL_VALUES)
  tax_channel?: (typeof TAX_CHANNEL_VALUES)[number];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(100)
  price_discount_approval_pct?: number;

  /* where the cost of free goods is booked */
  @IsOptional()
  @IsIn(['cogs', 'promotion_expense'])
  free_goods_cost_account?: 'cogs' | 'promotion_expense';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(720)
  override_valid_hours?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  max_active_customers?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  max_monthly_invoices?: number;
}
