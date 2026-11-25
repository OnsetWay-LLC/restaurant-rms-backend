import { Type } from 'class-transformer';
import {
  IsDateString,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

/* FR-CRM-004 — a manual visit (the customer came without an order). */
export class CreateManualVisitDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  party_size?: number;

  @IsOptional()
  @IsDateString()
  checked_in_at?: string;
}

export class ListVisitsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
