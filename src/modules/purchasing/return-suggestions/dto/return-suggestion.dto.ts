import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/* GET /purchasing/return-suggestions */
export class ListReturnSuggestionsQueryDto {
  @IsOptional()
  @IsIn(['draft', 'confirmed', 'dismissed'])
  status?: 'draft' | 'confirmed' | 'dismissed';

  @IsOptional()
  @IsUUID()
  supplier_id?: string;

  @IsOptional()
  @IsUUID()
  receipt_id?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

/* POST .../actions/confirm | dismiss */
export class DecideReturnSuggestionDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
