import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { BuilderSelectionDto } from '../../../menu/dto/builder.dto';
import { ORDER_TYPES } from '../orders.types';

import { SelectedModifierDto } from './order.dto';
import { VOID_REASONS } from './kitchen.dto';

/* FR-POS-041: replace the modifiers of a line (a sent line needs approval) */
export class EditLineModifiersDto {
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => SelectedModifierDto)
  modifiers!: SelectedModifierDto[];

  /* E3: missing = keep the current picks, null = remove them, object = replace them */
  @IsOptional()
  @ValidateNested()
  @Type(() => BuilderSelectionDto)
  builder?: BuilderSelectionDto | null;

  /* required once the line was sent to the kitchen */
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  approver_pin?: string;

  @IsOptional()
  @IsUUID()
  approver_user_id?: string;
}

/* FR-POS-045: swap one item for another */
export class SwapLineDto {
  @IsUUID()
  item_id!: string;

  /* omit to keep the quantity of the old line */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(9999)
  quantity?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => SelectedModifierDto)
  modifiers?: SelectedModifierDto[];

  /* E3: the picks of the NEW item (a build-your-order item) */
  @IsOptional()
  @ValidateNested()
  @Type(() => BuilderSelectionDto)
  builder?: BuilderSelectionDto | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(99999999)
  open_price?: number;

  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;

  /* void reason of the old line when it was already sent */
  @IsOptional()
  @IsIn(VOID_REASONS)
  reason_code?: (typeof VOID_REASONS)[number];

  /* sent line: returned = back to stock, waste = thrown away */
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

/* FR-POS-049 */
export class DuplicateLineDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(9999)
  quantity?: number;
}

export class CopyOrderDto {
  @IsOptional()
  @IsBoolean()
  include_notes?: boolean;
}

/* FR-POS-057 */
export class HoldLineDto {
  /* fire automatically at this time (ISO 8601); omit for a manual fire */
  @IsOptional()
  @IsISO8601()
  fire_at?: string;

  /* or: fire after this many minutes */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(720)
  minutes?: number;
}

export class HoldCourseDto extends HoldLineDto {
  @IsInt()
  @Min(1)
  @Max(9)
  course!: number;
}

export class FireCourseDto {
  @IsInt()
  @Min(1)
  @Max(9)
  course!: number;
}

export class HeldQueryDto {
  @IsUUID()
  branch_id!: string;
}

/* FR-POS-060 */
export class AckListQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  station_id?: string;

  /* default: open (pending + escalated) */
  @IsOptional()
  @IsIn(['open', 'pending', 'escalated', 'acknowledged'])
  status?: 'open' | 'pending' | 'escalated' | 'acknowledged';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class AckBatchDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  ids!: string[];
}

export class SetAckSettingsDto {
  @IsInt()
  @Min(10)
  @Max(3600)
  ack_escalate_seconds!: number;
}

/* FR-POS-044 */
/* B1: GET /pos/staff */
export class StaffQueryDto {
  @IsUUID()
  branch_id!: string;
}

export class QuickNotesQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  include_inactive?: 'true' | 'false';
}

export class CreateQuickNoteDto {
  /* omit for a note shared by every branch */
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  text!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(9999)
  sort_order?: number;
}

export class UpdateQuickNoteDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  text?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(9999)
  sort_order?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

/* FR-POS-036 */
export class FavoritesQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsIn(ORDER_TYPES)
  channel?: (typeof ORDER_TYPES)[number];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  limit?: number;

  /* best-seller window in days */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  days?: number;
}

export class PinFavoriteDto {
  @IsUUID()
  branch_id!: string;

  @IsUUID()
  item_id!: string;
}

/* FR-POS-035 */
export class PluLookupQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsIn(ORDER_TYPES)
  channel?: (typeof ORDER_TYPES)[number];
}

export class PluListQueryDto {
  @IsUUID()
  branch_id!: string;
}

export class SetPluDto {
  @IsUUID()
  branch_id!: string;

  @IsUUID()
  item_id!: string;

  @IsString()
  @Matches(/^[A-Za-z0-9]{1,12}$/)
  code!: string;
}

/* FR-POS-054 */
export class WasteQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;
}
