import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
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
  ValidateNested,
} from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

const toBool = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

/* ------------------------------ settings / config --------------------- */

export class UpdatePlanningSettingsDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000)
  cfo_cost_delta_threshold_pct?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(5)
  sensory_pass_score?: number;

  @IsOptional()
  @IsInt()
  @Min(7)
  @Max(30)
  monitoring_days?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000)
  monitor_threshold_pct?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  monitor_critical_days?: number;

  @IsOptional()
  @IsBoolean()
  strict_maker_checker?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(100)
  capacity_alert_pct?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000)
  deviation_note_pct?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  readiness_min_pct?: number;

  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(50)
  waste_repeat_count?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  waste_repeat_days?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  escalation_days?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  yield_alert_pct?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  yield_alert_periods?: number;

  @IsOptional()
  @IsBoolean()
  prefer_transfer?: boolean;
}

export class CfoThresholdDto {
  @IsNumber()
  @Min(0)
  @Max(1000)
  threshold_pct!: number;
}

export class UpsertItemParamsDto {
  @IsOptional()
  @IsNumber()
  @Min(0.0001)
  batch_size?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  shelf_life_days?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  min_order_qty?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  lead_time_days?: number | null;
}

export class UpsertRecipeParamsDto {
  @IsOptional()
  @IsUUID()
  station_id?: string | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  minutes_per_batch?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0.0001)
  batch_size?: number | null;

  @IsOptional()
  @IsBoolean()
  is_plannable?: boolean;
}

export class UpsertCapacityDto {
  @IsUUID()
  branch_id!: string;

  @IsUUID()
  station_id!: string;

  @IsOptional()
  @IsUUID()
  shift_template_id?: string | null;

  @IsInt()
  @Min(1)
  @Max(100000)
  capacity_minutes!: number;
}

export class ListCapacityQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

/* ------------------------------ plans ---------------------------------- */

export class PlanLineInputDto {
  @IsUUID()
  recipe_id!: string;

  @IsOptional()
  @IsDateString()
  plan_date?: string;

  @IsNumber()
  @Min(0)
  planned_qty!: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  deviation_note?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class CreatePlanDto {
  @IsUUID()
  branch_id!: string;

  @IsIn(['daily', 'weekly'])
  plan_type!: 'daily' | 'weekly';

  @IsDateString()
  period_start!: string;

  @IsOptional()
  @IsBoolean()
  auto_suggest?: boolean;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => PlanLineInputDto)
  lines?: PlanLineInputDto[];
}

export class UpdatePlanDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class UpdatePlanLineDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  planned_qty?: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  deviation_note?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  note?: string;

  @IsOptional()
  @IsUUID()
  station_id?: string | null;

  @IsOptional()
  @IsUUID()
  shift_template_id?: string | null;
}

export class ListPlansQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['draft', 'approved', 'frozen', 'closed', 'cancelled'])
  status?: string;

  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;
}

export class CancelPlanDto {
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

/* ------------------------------ requirements / suggestions ------------- */

export class DismissSuggestionDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class ConvertSuggestionDto {
  @IsIn(['purchase_order', 'purchase_request', 'transfer'])
  ref_type!: 'purchase_order' | 'purchase_request' | 'transfer';

  @IsUUID()
  ref_id!: string;
}

/* ------------------------------ schedule / prep sheets ------------------ */

export class ScheduleDto {
  @IsOptional()
  @IsBoolean()
  confirm_overload?: boolean;
}

export class RescheduleSlotDto {
  @IsOptional()
  @IsUUID()
  station_id?: string | null;

  @IsOptional()
  @IsUUID()
  shift_template_id?: string | null;

  @IsOptional()
  @IsBoolean()
  confirm_overload?: boolean;
}

export class PlanDateQueryDto {
  @IsOptional()
  @IsDateString()
  date?: string;
}

export class ScheduleQueryDto {
  @IsOptional()
  @IsDateString()
  date?: string;

  @IsOptional()
  @IsUUID()
  station_id?: string;
}

/* ------------------------------ execution -------------------------------- */

export class CreateLinkDto {
  @IsIn(['rcp_batch', 'prd_order', 'manual'])
  source_type!: 'rcp_batch' | 'prd_order' | 'manual';

  @IsOptional()
  @IsUUID()
  source_id?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  actual_qty?: number;
}

export class UpdateLinkDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  actual_qty?: number;

  @IsOptional()
  @IsIn([
    'raw_quality',
    'execution_error',
    'equipment',
    'recipe_defect',
    'staff_shortage',
    'measurement',
    'other',
  ])
  variance_cause?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  variance_note?: string;
}

/* ------------------------------ recipe change cycle ---------------------- */

export class CreateProposalDto {
  @IsUUID()
  recipe_id!: string;

  @IsUUID()
  proposed_version_id!: string;

  @Transform(trim)
  @IsString()
  @MinLength(5)
  @MaxLength(2000)
  rationale!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  yield_impact_note?: string;
}

export class UpdateProposalDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(5)
  @MaxLength(2000)
  rationale?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  yield_impact_note?: string;
}

export class ListProposalsQueryDto {
  @IsOptional()
  @IsUUID()
  recipe_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  status?: string;
}

export class TrialBatchDto {
  @IsOptional()
  @IsDateString()
  batch_date?: string;

  @IsNumber()
  @Min(0.0001)
  quantity!: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000)
  yield_pct?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  cost_total?: number;

  @IsIn(['acceptable', 'needs_adjustment', 'failed'])
  outcome!: 'acceptable' | 'needs_adjustment' | 'failed';

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class SensoryScoresDto {
  @IsInt()
  @Min(1)
  @Max(5)
  taste!: number;

  @IsInt()
  @Min(1)
  @Max(5)
  texture!: number;

  @IsInt()
  @Min(1)
  @Max(5)
  appearance!: number;

  @IsInt()
  @Min(1)
  @Max(5)
  aroma!: number;

  @IsInt()
  @Min(1)
  @Max(5)
  consistency!: number;
}

export class SensoryEvaluationDto {
  @IsUUID()
  trial_batch_id!: string;

  @ValidateNested()
  @Type(() => SensoryScoresDto)
  scores!: SensoryScoresDto;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  comments?: string;
}

export class TrainingSessionDto {
  @IsOptional()
  @IsUUID()
  station_id?: string;

  @IsOptional()
  @IsDateString()
  session_date?: string;

  @IsOptional()
  @IsUUID()
  trainer_id?: string;

  @IsInt()
  @Min(0)
  @Max(1000)
  attendee_count!: number;

  @IsNumber()
  @Min(0)
  @Max(100)
  readiness_pct!: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class VoidTrainingDto {
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

export class DecisionDto {
  @IsIn(['approved', 'rejected'])
  decision!: 'approved' | 'rejected';

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class PublishProposalDto {
  @IsOptional()
  @IsDateString()
  effective_date?: string;
}

export class RollbackDto {
  @Transform(trim)
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;
}

export class ExtendMonitoringDto {
  @IsInt()
  @Min(1)
  @Max(30)
  days!: number;
}

/* ------------------------------ clarity ---------------------------------- */

export class ClarityQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  station_id?: string;

  @IsOptional()
  @IsDateString()
  date?: string;
}

export class AttributeWasteDto {
  @IsOptional()
  @IsUUID()
  movement_id?: string;

  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  recipe_id?: string;

  @IsOptional()
  @IsUUID()
  station_id?: string;

  @IsOptional()
  @IsUUID()
  item_id?: string;

  @IsIn([
    'recipe_defect',
    'execution_error',
    'forecast_error',
    'storage',
    'supplier_quality',
    'equipment',
    'other',
  ])
  root_cause!: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  impact_value?: number;

  @IsOptional()
  @IsDateString()
  incident_at?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class WasteListQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  recipe_id?: string;
}

export class UnattributedQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  overdue_only?: boolean;
}

export class CreateActionDto {
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  title!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  station_id?: string;

  @IsOptional()
  @IsUUID()
  recipe_id?: string;

  @IsOptional()
  @IsUUID()
  source_alert_id?: string;

  @IsOptional()
  @IsIn(['info', 'warning', 'critical'])
  severity?: 'info' | 'warning' | 'critical';

  @IsOptional()
  @IsUUID()
  owner_user_id?: string;

  @IsOptional()
  @IsDateString()
  due_date?: string;
}

export class UpdateActionDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsOptional()
  @IsIn(['open', 'in_progress', 'done', 'cancelled'])
  status?: 'open' | 'in_progress' | 'done' | 'cancelled';

  @IsOptional()
  @IsUUID()
  owner_user_id?: string;

  @IsOptional()
  @IsDateString()
  due_date?: string;
}

export class ListActionsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['open', 'in_progress', 'done', 'cancelled'])
  status?: string;
}

export class ListAlertsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['open', 'resolved'])
  status?: string;
}
