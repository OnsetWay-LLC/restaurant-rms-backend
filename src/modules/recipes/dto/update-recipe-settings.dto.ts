import {
  IsInt,
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * PUT /recipes/settings — every field optional.
 * Kitchen fields (rcp.settings.configure): approver_role_codes,
 * yield_variance_warning_pts, auto_86_interval_minutes.
 * Cost fields (rcp.settings.configure_cost): food_cost_warning_pct,
 * food_cost_critical_pct, substitute_approval_pct.
 */
export class UpdateRecipeSettingsDto {
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(30)
  @ArrayUnique()
  @IsString({ each: true })
  @MaxLength(50, { each: true })
  approver_role_codes?: string[];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100)
  food_cost_warning_pct?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100)
  food_cost_critical_pct?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  substitute_approval_pct?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  yield_variance_warning_pts?: number;

  /* B-4b — how often the automatic 86 check runs */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1440)
  auto_86_interval_minutes?: number;
}
