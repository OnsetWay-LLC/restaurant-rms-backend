import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumberString,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export const ITEM_STATUSES = [
  'queued',
  'cooking',
  'ready',
  'bumped',
  'void_requested',
  'voided',
] as const;

export const REPORT_86_REASONS = [
  'out_of_stock',
  'ingredient_missing',
  'equipment_failure',
  'quality_issue',
  'other',
] as const;

export const WASTE_REASONS = [
  'spoiled',
  'burnt',
  'dropped',
  'wrong_prep',
  'customer_return',
  'other',
] as const;

export class KdsBranchQueryDto {
  @IsUUID()
  branch_id!: string;
}

export class KdsTicketsQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  station_id?: string;

  /* "true" also lists closed (bumped / voided) tickets of the last 2 hours */
  @IsOptional()
  @IsIn(['true', 'false'])
  include_closed?: string;
}

export class KdsEventsQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  ticket_id?: string;

  @IsOptional()
  @IsUUID()
  item_id?: string;

  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}

/* every kitchen action may carry the client key that makes it idempotent (BR-KDS-08) */
export class KdsActionDto {
  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(64)
  client_generated_id?: string;
}

export class KdsVoidRequestDto extends KdsActionDto {
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  reason!: string;
}

export class KdsPriorityDto {
  /* 0 normal, 1 high, 2 rush */
  @IsInt()
  @Min(0)
  @Max(2)
  priority!: number;
}

export class KdsMoveTicketDto {
  @IsUUID()
  station_id!: string;
}

export class UpdateKdsSettingsDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsInt()
  @Min(30)
  @Max(7200)
  default_target_prep_seconds?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(99)
  warn_pct?: number;

  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(300)
  critical_pct?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  rush_threshold?: number;

  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(99)
  rush_exit_pct?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3600)
  recall_window_seconds?: number;

  @IsOptional()
  @IsBoolean()
  course_auto_hold?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3600)
  auto_fire_delay_seconds?: number;
}

export class UpdateStationSettingsDto {
  @IsOptional()
  @IsInt()
  @Min(30)
  @Max(7200)
  target_prep_seconds?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(99)
  warn_pct?: number | null;

  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(300)
  critical_pct?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  rush_threshold?: number | null;

  @IsOptional()
  @IsUUID()
  printer_id?: string | null;

  @IsOptional()
  @IsUUID()
  fallback_printer_id?: string | null;
}

export class KdsRushDto {
  @IsBoolean()
  active!: boolean;
}

export class CreatePrinterDto {
  @IsUUID()
  branch_id!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name!: string;

  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9_-]{1,40}$/)
  provider_key?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  address?: string;

  @IsOptional()
  @IsUUID()
  device_id?: string;

  /* kitchen_tickets | customer_receipts | reports | labels (checked by the service: 422) */
  @IsOptional()
  purpose?: unknown;

  /* network | usb | bluetooth */
  @IsOptional()
  connection_type?: unknown;

  /* 80mm | 58mm | a4 | a5 */
  @IsOptional()
  paper_width?: unknown;

  /* 1-5 */
  @IsOptional()
  copies?: unknown;

  @IsOptional()
  is_default_for_purpose?: unknown;
}

export class UpdatePrinterDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9_-]{1,40}$/)
  provider_key?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  address?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsUUID()
  device_id?: string;

  /* kitchen_tickets | customer_receipts | reports | labels (checked by the service: 422) */
  @IsOptional()
  purpose?: unknown;

  /* network | usb | bluetooth */
  @IsOptional()
  connection_type?: unknown;

  /* 80mm | 58mm | a4 | a5 */
  @IsOptional()
  paper_width?: unknown;

  /* 1-5 */
  @IsOptional()
  copies?: unknown;

  @IsOptional()
  is_default_for_purpose?: unknown;
}

export class PrintJobsQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsIn(['queued', 'printed', 'failed', 'rerouted', 'simulated'])
  status?: string;

  @IsOptional()
  @IsUUID()
  ticket_id?: string;
}

export class ReprintDto {
  @IsOptional()
  @IsUUID()
  printer_id?: string;
}

export class Report86Dto {
  @IsIn(REPORT_86_REASONS)
  reason_code!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class ReportWasteDto {
  @IsIn(WASTE_REASONS)
  reason_code!: string;

  /* defaults to the item quantity */
  @IsOptional()
  @IsNumberString()
  qty?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}
