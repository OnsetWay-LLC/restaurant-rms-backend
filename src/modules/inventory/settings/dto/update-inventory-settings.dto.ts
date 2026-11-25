import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';

/*
 * PUT /inventory/settings — send only the fields to change.
 */
export class UpdateInventorySettingsDto {
  @IsOptional()
  @IsBoolean()
  allow_negative_stock?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3650)
  near_expiry_alert_days?: number;

  @IsOptional()
  @IsBoolean()
  auto_voucher_for_movements?: boolean;
}
