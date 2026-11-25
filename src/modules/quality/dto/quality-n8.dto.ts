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
  MinLength,
} from 'class-validator';

import { MEAL_KINDS } from './quality.dto';
import type { MealKind } from './quality.dto';

export class CreateDishMealDto {
  @IsUUID() branch_id!: string;

  @IsIn([...MEAL_KINDS]) kind!: MealKind;

  /* required for staff_meal */
  @IsOptional() @IsUUID() employee_id?: string;

  @IsUUID() menu_item_id!: string;

  @IsUUID() warehouse_id!: string;

  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(100) portions!: number;

  @IsOptional() @IsString() @MaxLength(500) notes?: string;

  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(50)
  client_generated_id?: string;
}

export class RejectDishMealDto {
  @IsString() @MinLength(3) @MaxLength(500) reason!: string;
}

export class SetComplianceScheduleDto {
  @IsUUID() branch_id!: string;

  /* checks wanted per week in this branch (0 turns the reminder off) */
  @IsInt() @Min(0) @Max(100) checks_per_week!: number;

  @IsOptional() @IsBoolean() is_active?: boolean;
}

export class ComplianceDueQueryDto {
  @IsOptional() @IsUUID() branch_id?: string;
}
