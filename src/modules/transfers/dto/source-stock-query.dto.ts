import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * GET /transfers/source-stock — what the source warehouse can send.
 */
export class SourceStockQueryDto {
  @IsUUID()
  source_warehouse_id!: string;

  @IsUUID()
  target_warehouse_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}
