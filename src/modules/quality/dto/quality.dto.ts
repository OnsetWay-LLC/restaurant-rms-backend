import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export const WASTE_STAGES = [
  'receiving',
  'storage',
  'prep',
  'cooking',
  'service',
  'expiry',
] as const;
export type WasteStage = (typeof WASTE_STAGES)[number];

export const MEAL_KINDS = [
  'staff_meal',
  'hospitality',
  'complimentary',
] as const;
export type MealKind = (typeof MEAL_KINDS)[number];

export const SEVERITIES = ['info', 'warning', 'critical'] as const;

export const COMPLAINT_CATEGORIES = [
  'foreign_object',
  'undercooked',
  'cold',
  'short_quantity',
  'suspected_poisoning',
  'other',
] as const;

export const CONTROL_POINT_KINDS = [
  'fridge',
  'freezer',
  'oven',
  'chiller',
  'hot_hold',
  'other',
] as const;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export class PageQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}

/* ---------------- settings ---------------- */

export class UpdateQualitySettingsDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000)
  variance_review_threshold_pct?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  waste_repeat_count?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  waste_repeat_days?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  complaint_pattern_count?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  complaint_pattern_days?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  compliance_alert_threshold?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  compliance_alert_window?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  compliance_default_tolerance_pct?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  haccp_overdue_grace_minutes?: number;
}

/* ---------------- waste ---------------- */

export class CreateWasteReasonDto {
  @IsString()
  @Matches(/^[a-z][a-z0-9_]{1,39}$/)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name_ar!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name_en!: string;

  @IsArray()
  @ArrayMinSize(1)
  @IsIn([...WASTE_STAGES], { each: true })
  stages!: WasteStage[];

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  sort_order?: number;
}

export class UpdateWasteReasonDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name_ar?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name_en?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsIn([...WASTE_STAGES], { each: true })
  stages?: WasteStage[];

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  sort_order?: number;
}

export class SetWastePolicyDto {
  /* omitted = the default policy of every branch without its own row */
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(1000000000)
  approval_threshold!: number;
}

export class CreateWasteLogDto {
  @IsUUID()
  branch_id!: string;

  @IsUUID()
  warehouse_id!: string;

  @IsUUID()
  batch_id!: string;

  @IsIn([...WASTE_STAGES])
  stage!: WasteStage;

  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  reason_code!: string;

  /* in the item base unit; the VALUE is never sent (BR-QLT-03) */
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  qty!: number;

  @IsOptional()
  @IsUUID()
  location_id?: string;

  @IsOptional()
  @IsUUID()
  production_order_id?: string;

  @IsOptional()
  @IsIn(['rcp_production', 'prd_order'])
  production_ref_type?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(64)
  client_generated_id?: string;
}

export class ListWasteQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['pending_approval', 'approved', 'rejected', 'voided'])
  status?: string;

  @IsOptional()
  @IsIn([...WASTE_STAGES])
  stage?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  reason_code?: string;

  @IsOptional()
  @IsUUID()
  item_id?: string;

  @IsOptional()
  @IsUUID()
  batch_id?: string;

  @IsOptional()
  @Matches(ISO_DAY)
  from?: string;

  @IsOptional()
  @Matches(ISO_DAY)
  to?: string;
}

export class DecisionDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class RequiredReasonDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

/* ---------------- HACCP ---------------- */

export class CreateHaccpTemplateDto {
  @IsUUID()
  branch_id!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

  @IsInt()
  @Min(5)
  @Max(10080)
  interval_minutes!: number;
}

export class UpdateHaccpTemplateDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(10080)
  interval_minutes?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class CreateControlPointDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  template_id?: string;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,30}$/)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

  @IsIn([...CONTROL_POINT_KINDS])
  kind!: string;

  /* critical lower / upper limits in degrees C (at least one) */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-100)
  @Max(1000)
  min_temp?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-100)
  @Max(1000)
  max_temp?: number;

  /* own schedule; omitted = the template's */
  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(10080)
  interval_minutes?: number;
}

export class UpdateControlPointDto {
  @IsOptional()
  @IsUUID()
  template_id?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-100)
  @Max(1000)
  min_temp?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-100)
  @Max(1000)
  max_temp?: number;

  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(10080)
  interval_minutes?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class CreateTemperatureDto {
  @IsUUID()
  control_point_id!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-100)
  @Max(1000)
  reading!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsIn(['manual', 'sensor'])
  source?: string;

  /* a correction points to the reading it replaces; the original stays */
  @IsOptional()
  @IsUUID()
  corrects_log_id?: string;

  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(64)
  client_generated_id?: string;
}

export class ListTemperatureQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  control_point_id?: string;

  @IsOptional()
  @IsIn(['normal', 'breach'])
  status?: string;

  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;

  @IsOptional()
  @IsIn(['json', 'csv'])
  format?: string;
}

export class ListControlPointsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  active_only?: string;
}

/* ---------------- trace / holds ---------------- */

export class TraceQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  depth?: number;

  @IsOptional()
  @IsUUID()
  line_id?: string;
}

export class CreateHoldDto {
  @IsUUID()
  batch_id!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class ReleaseHoldDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  note!: string;
}

export class CloseHoldDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class ListHoldsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(['active', 'released', 'closed'])
  status?: string;

  @IsOptional()
  @IsIn(['hold', 'recall'])
  kind?: string;

  @IsOptional()
  @IsUUID()
  batch_id?: string;
}

export class MenuItemHoldQueryDto {
  @IsUUID()
  branch_id!: string;
}

/* ---------------- staff meals ---------------- */

export class CreateMealDto {
  @IsUUID()
  branch_id!: string;

  @IsIn([...MEAL_KINDS])
  kind!: MealKind;

  /* required for staff_meal */
  @IsOptional()
  @IsUUID()
  employee_id?: string;

  @IsOptional()
  @IsUUID()
  order_id?: string;

  @IsOptional()
  @IsUUID()
  complaint_id?: string;

  @IsUUID()
  warehouse_id!: string;

  @IsUUID()
  item_id!: string;

  /* item base unit */
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  qty!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(64)
  client_generated_id?: string;
}

export class ListMealsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn([...MEAL_KINDS])
  kind?: string;

  @IsOptional()
  @IsIn(['pending_approval', 'approved', 'rejected', 'voided'])
  status?: string;

  @IsOptional()
  @IsUUID()
  employee_id?: string;

  @IsOptional()
  @Matches(ISO_DAY)
  from?: string;

  @IsOptional()
  @Matches(ISO_DAY)
  to?: string;
}

export class SetMealLimitDto {
  @IsIn([...MEAL_KINDS])
  kind!: MealKind;

  /* omitted = default limit of the kind */
  @IsOptional()
  @IsUUID()
  employee_id?: string;

  @IsInt()
  @Min(0)
  @Max(1000)
  daily_max_count!: number;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(1000000000)
  monthly_max_value!: number;
}

export class MealReportQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @Matches(/^\d{4}-\d{2}$/)
  month!: string;
}

/* ---------------- complaints ---------------- */

export class CreateComplaintDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsIn(['complaint', 'return'])
  kind?: string;

  @IsOptional()
  @IsUUID()
  order_id?: string;

  @IsOptional()
  @IsUUID()
  order_line_id?: string;

  @IsOptional()
  @IsUUID()
  menu_item_id?: string;

  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsIn([...COMPLAINT_CATEGORIES])
  category!: string;

  @IsIn([...SEVERITIES])
  severity!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(2000)
  description!: string;
}

export class ComplaintCompensationDto {
  @IsUUID()
  warehouse_id!: string;

  @IsUUID()
  item_id!: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  qty!: number;
}

export class CloseComplaintDto {
  /* BR-QLT-15 - mandatory for critical complaints */
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  resolution_note?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => ComplaintCompensationDto)
  compensation?: ComplaintCompensationDto;
}

export class ListComplaintsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['open', 'investigating', 'resolved'])
  status?: string;

  @IsOptional()
  @IsIn([...SEVERITIES])
  severity?: string;

  @IsOptional()
  @IsUUID()
  menu_item_id?: string;

  @IsOptional()
  @Matches(ISO_DAY)
  from?: string;

  @IsOptional()
  @Matches(ISO_DAY)
  to?: string;
}

/* ---------------- recipe compliance ---------------- */

export class ComplianceLineDto {
  @IsUUID()
  inventory_item_id!: string;

  /* omitted = base_qty / yield of the recipe version */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  expected_qty?: number;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  actual_qty!: number;

  /* omitted = compliance_default_tolerance_pct of the expected qty */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  tolerance_qty?: number;
}

export class CreateComplianceCheckDto {
  @IsUUID()
  branch_id!: string;

  @IsUUID()
  recipe_id!: string;

  @IsOptional()
  @IsUUID()
  cook_employee_id?: string;

  @IsOptional()
  @IsIn(['random', 'scheduled'])
  check_type?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ComplianceLineDto)
  lines?: ComplianceLineDto[];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  appearance_score?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  steps_score?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class ComplianceIndexQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  recipe_id?: string;

  @IsOptional()
  @IsUUID()
  cook_employee_id?: string;

  @IsOptional()
  @Matches(ISO_DAY)
  from?: string;

  @IsOptional()
  @Matches(ISO_DAY)
  to?: string;
}

export class ListComplianceQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  recipe_id?: string;
}

/* ---------------- variance / cost allocation ---------------- */

export class VarianceQueryDto extends PageQueryDto {
  @IsUUID()
  branch_id!: string;

  @Matches(ISO_DAY)
  date!: string;

  @IsOptional()
  @IsIn(['ok', 'needs_review'])
  status?: string;
}

export class ComputeVarianceDto {
  @IsUUID()
  branch_id!: string;

  @Matches(ISO_DAY)
  date!: string;
}

export class CostAllocationQueryDto {
  @IsUUID()
  branch_id!: string;

  @Matches(ISO_DAY)
  from!: string;

  @Matches(ISO_DAY)
  to!: string;
}

export class CostAllocationCompareQueryDto {
  /* comma separated branch ids */
  @IsString()
  @Matches(/^[0-9a-fA-F-]{36}(,[0-9a-fA-F-]{36})*$/)
  branch_ids!: string;

  @Matches(ISO_DAY)
  from!: string;

  @Matches(ISO_DAY)
  to!: string;
}

/* ---------------- segregation ---------------- */

export class UpdateSegregationRuleDto {
  @IsOptional()
  @IsBoolean()
  is_enabled?: boolean;

  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  exempt_branch_ids?: string[];

  /* mandatory when disabling a rule or adding an exception */
  @IsOptional()
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason?: string;
}

export class BulkSegregationDto {
  @IsBoolean()
  is_enabled!: boolean;

  @IsOptional()
  @IsBoolean()
  confirm?: boolean;

  @IsString()
  @MaxLength(500)
  reason!: string;
}

/* ---------------- alerts ---------------- */

export class ListAlertsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['open', 'acknowledged'])
  status?: string;

  @IsOptional()
  @IsIn([...SEVERITIES])
  severity?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  event_type?: string;
}

export class UpdateAlertRuleDto {
  @IsOptional()
  @IsBoolean()
  is_enabled?: boolean;

  @IsOptional()
  @IsIn([...SEVERITIES])
  severity?: string;

  /* null = never escalate */
  @IsOptional()
  @ValidateIf((_o, value) => value !== null)
  @IsInt()
  @Min(1)
  @Max(10080)
  escalate_after_minutes?: number | null;
}
