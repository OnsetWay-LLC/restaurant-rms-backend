import { Type } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

import { RECIPE_EVENT_TYPES } from '../recipe-history.types';
import type { RecipeEventType } from '../recipe-history.types';

export class RecipeHistoryQueryDto {
  @IsOptional()
  @IsDateString({ strict: true })
  from?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  to?: string;

  @IsOptional()
  @IsUUID()
  actor_user_id?: string;

  @IsOptional()
  @IsIn(RECIPE_EVENT_TYPES)
  event_type?: RecipeEventType;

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

export class CompareVersionsQueryDto {
  @IsUUID()
  from_version_id!: string;

  @IsUUID()
  to_version_id!: string;
}
