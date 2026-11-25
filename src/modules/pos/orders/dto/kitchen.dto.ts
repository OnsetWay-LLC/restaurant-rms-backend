import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export const VOID_REASONS = [
  'not_prepared',
  'customer_changed_mind',
  'wrong_item',
  'quality_issue',
  'other',
] as const;

export class CreateStationDto {
  @IsUUID()
  branch_id!: string;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,30}$/)
  code!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name!: string;
}

export class UpdateStationDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

/* exactly one of item_id, category_id, is_default */
export class SetRouteDto {
  @IsUUID()
  branch_id!: string;

  @IsUUID()
  station_id!: string;

  @IsOptional()
  @IsUUID()
  item_id?: string;

  @IsOptional()
  @IsUUID()
  category_id?: string;

  @IsOptional()
  @IsBoolean()
  is_default?: boolean;
}

export class BranchQueryDto {
  @IsUUID()
  branch_id!: string;
}

export class TicketsQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  station_id?: string;

  @IsOptional()
  @IsIn(['sent', 'ready'])
  status?: 'sent' | 'ready';
}

export class SetBranchSettingsDto {
  @IsOptional()
  @IsUUID()
  sales_warehouse_id?: string | null;

  /* E4: cheques above this amount (JOD) need a manager approval */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(99999999)
  cheque_approval_threshold?: number;

  /* E5: alert this many days before a cheque falls due */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(60)
  cheque_alert_days?: number;

  /* B4 */
  @IsOptional()
  @IsIn(['individual', 'shared_by_hours'])
  tip_mode?: 'individual' | 'shared_by_hours';

  /* B11: QR orders sell at dine-in prices */
  @IsOptional()
  @IsBoolean()
  qr_same_price?: boolean;
}

export class SendToKitchenDto {
  /* omit to send every line not sent yet */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsUUID('all', { each: true })
  line_ids?: string[];

  /* FR-POS-056: send only this course (also fires held lines of it) */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(9)
  course?: number;
}

export class VoidLineDto {
  @IsIn(VOID_REASONS)
  reason_code!: (typeof VOID_REASONS)[number];

  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;

  /* omit to void the whole line (B8: a part is an official partial void) */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(9999)
  quantity?: number;

  /* FR-POS-054: returned = back to stock, waste = thrown away.
     Default: not_prepared returns, any other reason is waste. */
  @IsOptional()
  @IsIn(['returned', 'waste'])
  disposition?: 'returned' | 'waste';

  @IsOptional()
  @IsString()
  @MaxLength(20)
  approver_pin?: string;

  @IsOptional()
  @IsUUID()
  approver_user_id?: string;
}
