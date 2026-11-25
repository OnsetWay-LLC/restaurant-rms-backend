import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsISO8601,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

export class AssignTableDto {
  @IsUUID()
  table_id!: string;

  /* allow a table with fewer seats than the party (the manager knows the tables can be joined) */
  @IsOptional() @IsBoolean() allow_undersized?: boolean;
}

export class SeatReservationDto {
  /* assign (or change) the table in the same call */
  @IsOptional() @IsUUID() table_id?: string;

  /* seat the party although the POS shows the table as occupied */
  @IsOptional() @IsBoolean() force?: boolean;
}

export class FloorQueryDto {
  @IsUUID()
  branch_id!: string;

  /* the moment to look at (default: now) */
  @IsOptional() @IsISO8601() at?: string;

  /* how far ahead a booking still counts as "reserved soon" (default 120) */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(15)
  @Max(720)
  horizon_minutes?: number;
}

export class AutoAssignDto {
  @IsUUID()
  branch_id!: string;
}
