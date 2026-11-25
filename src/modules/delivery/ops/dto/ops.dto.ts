import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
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

import {
  CANCEL_PARTIES,
  CLASSIFICATIONS,
  DECISIONS,
  FAIL_REASONS,
  PAYMENT_MODES,
  REJECT_REASONS,
  RESOLUTIONS,
  SOURCES,
} from '../ops.constants';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_MSG = 'must be YYYY-MM-DD';

export class PageQueryDto {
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

/* ------------------------------ orders ----------------------------- */

export class OneTimeAddressDto {
  @IsString()
  @MaxLength(200)
  line1!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  line2?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  city?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  area?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  building?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;
}

export class CreateDeliveryOrderDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  pos_order_id?: string;

  @IsOptional()
  @IsUUID()
  customer_id?: string;

  /* a saved CRM address ... */
  @IsOptional()
  @IsUUID()
  address_id?: string;

  /* ... or a one-time address */
  @IsOptional()
  @ValidateNested()
  @Type(() => OneTimeAddressDto)
  address?: OneTimeAddressDto;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  recipient_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  recipient_phone?: string;

  @IsOptional()
  @IsIn(SOURCES)
  source?: (typeof SOURCES)[number];

  /* basket total when there is no POS order to read it from */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  subtotal?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  discount_total?: number;

  @IsOptional()
  @IsIn(PAYMENT_MODES)
  payment_mode?: (typeof PAYMENT_MODES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class ListDeliveryOrdersQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsUUID()
  driver_id?: string;

  @IsOptional()
  @Matches(DATE, { message: `from ${DATE_MSG}` })
  from?: string;

  @IsOptional()
  @Matches(DATE, { message: `to ${DATE_MSG}` })
  to?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  late?: string;
}

export class BoardQueryDto {
  @IsUUID()
  branch_id!: string;
}

export class TransitionDto {
  @IsString()
  to!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;

  /* offline devices send the time the event really happened */
  @IsOptional()
  @IsDateString()
  occurred_at?: string;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;

  /* delivered: cash handed over by the customer (default: cash_to_collect) */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  cash_collected?: number;
}

export class ChangeAddressDto {
  @IsOptional()
  @IsUUID()
  address_id?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => OneTimeAddressDto)
  address?: OneTimeAddressDto;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class AdjustPromiseDto {
  @IsInt()
  @Min(1)
  @Max(240)
  add_minutes!: number;

  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

export class FailDeliveryDto {
  @IsIn(FAIL_REASONS)
  reason_code!: (typeof FAIL_REASONS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsNumber()
  latitude?: number;

  @IsOptional()
  @IsNumber()
  longitude?: number;
}

export class DispositionDto {
  @IsString()
  @MaxLength(150)
  name!: string;

  @IsIn(['resellable', 'waste'])
  fate!: 'resellable' | 'waste';

  @IsOptional()
  @IsNumber()
  @Min(0)
  quantity?: number;
}

export class DecideFailedDto {
  @IsIn(DECISIONS)
  decision!: (typeof DECISIONS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => DispositionDto)
  dispositions?: DispositionDto[];
}

export class CancelDeliveryOrderDto {
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

export class ForceStatusDto {
  @IsString()
  to!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

/* ------------------------------ dispatch ----------------------------- */

export class AssignDto {
  @IsUUID()
  order_id!: string;

  @IsUUID()
  driver_id!: string;

  /* optimistic lock: the version the dispatcher saw */
  @IsOptional()
  @IsInt()
  expected_version?: number;

  @IsOptional()
  @IsBoolean()
  override_capacity?: boolean;
}

export class CreateTripDto {
  @IsUUID()
  driver_id!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @IsUUID(undefined, { each: true })
  order_ids!: string[];

  @IsOptional()
  @IsBoolean()
  override_capacity?: boolean;
}

export class RejectAssignmentDto {
  @IsString()
  @MinLength(2)
  @MaxLength(300)
  reason!: string;
}

export class SuggestionsQueryDto {
  @IsUUID()
  branch_id!: string;
}

/* ------------------------------ driver cash ----------------------------- */

export class IssueFloatDto {
  @IsUUID()
  driver_id!: string;

  @IsUUID()
  branch_id!: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  amount!: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class HandoverDto extends IssueFloatDto {}

export class PositionQueryDto {
  @IsUUID()
  branch_id!: string;
}

export class SettleDriverDto {
  @IsUUID()
  driver_id!: string;

  @IsUUID()
  branch_id!: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  handed_over!: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  variance_reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class ReverseDto {
  @IsString()
  @MinLength(3)
  @MaxLength(400)
  reason!: string;
}

export class ListSettlementsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  driver_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Matches(DATE, { message: `from ${DATE_MSG}` })
  from?: string;

  @IsOptional()
  @Matches(DATE, { message: `to ${DATE_MSG}` })
  to?: string;
}

/* ------------------------------ platform orders ----------------------------- */

export class ManualLineDto {
  @IsString()
  @MaxLength(100)
  external_code!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name?: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  quantity!: number;

  /* default: the price of the published platform price list */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  unit_price?: number;
}

export class ManualPlatformOrderDto {
  @IsUUID()
  provider_id!: string;

  @IsUUID()
  branch_id!: string;

  @IsString()
  @MaxLength(100)
  provider_order_id!: string;

  @IsIn(['provider_collects', 'restaurant_collects'])
  collection_mode!: 'provider_collects' | 'restaurant_collects';

  @IsDateString()
  placed_at!: string;

  @IsOptional()
  @IsIn(['delivery', 'pickup'])
  order_type?: 'delivery' | 'pickup';

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ManualLineDto)
  lines!: ManualLineDto[];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  tax_total?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  delivery_fee?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  discount_total?: number;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  promo_campaign_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  customer_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  customer_phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  address_text?: string;
}

export class AcceptPlatformOrderDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(180)
  prep_minutes?: number;

  @IsOptional()
  @IsBoolean()
  force_unmapped?: boolean;
}

export class RejectPlatformOrderDto {
  @IsIn(REJECT_REASONS)
  reason!: (typeof REJECT_REASONS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class PlatformStatusDto {
  @IsIn(['preparing', 'ready', 'picked_up', 'delivered'])
  to!: 'preparing' | 'ready' | 'picked_up' | 'delivered';
}

export class CancelPlatformOrderDto {
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;

  @IsOptional()
  @IsIn(CANCEL_PARTIES)
  party?: (typeof CANCEL_PARTIES)[number];
}

export class ListPlatformOrdersQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  provider_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @Matches(DATE, { message: `from ${DATE_MSG}` })
  from?: string;

  @IsOptional()
  @Matches(DATE, { message: `to ${DATE_MSG}` })
  to?: string;
}

export class ListWebhookEventsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  provider_id?: string;

  @IsOptional()
  @IsString()
  status?: string;
}

/* ------------------------------ statements ----------------------------- */

export class ColumnMapDto {
  @IsOptional()
  @IsString()
  external_order_id?: string;

  @IsOptional()
  @IsString()
  line_date?: string;

  @IsOptional()
  @IsString()
  line_type?: string;

  @IsOptional()
  @IsString()
  gross_amount?: string;

  @IsOptional()
  @IsString()
  commission_amount?: string;

  @IsOptional()
  @IsString()
  commission_tax?: string;

  @IsOptional()
  @IsString()
  promo_amount?: string;

  @IsOptional()
  @IsString()
  fee_amount?: string;

  @IsOptional()
  @IsString()
  net_amount?: string;
}

export class CreateTemplateDto {
  @IsUUID()
  provider_id!: string;

  @IsString()
  @MaxLength(100)
  name!: string;

  @IsOptional()
  @IsIn([',', ';', '\t', '|'])
  delimiter?: string;

  @ValidateNested()
  @Type(() => ColumnMapDto)
  column_map!: ColumnMapDto;

  @IsOptional()
  @IsBoolean()
  is_default?: boolean;
}

export class ImportStatementDto {
  @IsUUID()
  provider_id!: string;

  @IsUUID()
  branch_id!: string;

  @Matches(DATE, { message: `period_from ${DATE_MSG}` })
  period_from!: string;

  @Matches(DATE, { message: `period_to ${DATE_MSG}` })
  period_to!: string;

  /* the CSV file content as text (JSON bodies are limited to 1 MB) */
  @IsString()
  @MinLength(5)
  csv_text!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  file_name?: string;

  @IsOptional()
  @IsUUID()
  template_id?: string;

  /* used instead of a saved template */
  @IsOptional()
  @ValidateNested()
  @Type(() => ColumnMapDto)
  column_map?: ColumnMapDto;

  @IsOptional()
  @IsIn([',', ';', '\t', '|'])
  delimiter?: string;

  /* total transfer announced by the platform; the lines must add up to it */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  declared_payout?: number;

  @IsOptional()
  @IsBoolean()
  accept_unbalanced?: boolean;
}

export class ManualStatementLineDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  external_order_id?: string;

  @IsOptional()
  @IsIn(['order', 'adjustment', 'refund', 'fee', 'bonus', 'payout'])
  line_type?: string;

  @IsOptional()
  @Matches(DATE, { message: `line_date ${DATE_MSG}` })
  line_date?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  gross_amount?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  commission_amount?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  commission_tax?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  promo_amount?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  fee_amount?: number;

  @IsNumber({ maxDecimalPlaces: 4 })
  net_amount!: number;
}

export class ManualStatementDto {
  @IsUUID()
  provider_id!: string;

  @IsUUID()
  branch_id!: string;

  @Matches(DATE, { message: `period_from ${DATE_MSG}` })
  period_from!: string;

  @Matches(DATE, { message: `period_to ${DATE_MSG}` })
  period_to!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ManualStatementLineDto)
  lines!: ManualStatementLineDto[];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  declared_payout?: number;

  @IsOptional()
  @IsBoolean()
  accept_unbalanced?: boolean;
}

export class ListStatementsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  provider_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

export class StatementLinesQueryDto extends PageQueryDto {
  @IsOptional()
  @IsString()
  match_status?: string;
}

/* ------------------------------ reconciliation ----------------------------- */

export class ReconItemsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  provider_id?: string;

  @IsOptional()
  @IsUUID()
  statement_id?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  diff_type?: string;
}

export class ResolveItemDto {
  @IsIn(RESOLUTIONS)
  resolution!: (typeof RESOLUTIONS)[number];

  @IsOptional()
  @IsIn(CLASSIFICATIONS)
  classification?: (typeof CLASSIFICATIONS)[number];

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  note!: string;
}

export class EscalateDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  note!: string;
}

export class OpenDisputeDto {
  @IsUUID()
  recon_item_id!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  amount?: number;
}

export class DisputeProgressDto {
  @IsIn(['submitted', 'won', 'lost', 'cancelled'])
  to!: 'submitted' | 'won' | 'lost' | 'cancelled';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  provider_ref?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  outcome_amount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class DecideDisputeDto {
  @IsIn(['approve', 'reject'])
  decision!: 'approve' | 'reject';

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class ListDisputesQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  provider_id?: string;

  @IsOptional()
  @IsString()
  status?: string;
}

/* ------------------------------ cycles ----------------------------- */

export class ListCyclesQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  provider_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  status?: string;
}

export class CreatePayoutDto {
  @IsUUID()
  provider_id!: string;

  @IsOptional()
  @IsUUID()
  bank_statement_line_id?: string;

  @IsOptional()
  @IsUUID()
  bank_account_id?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  amount?: number;

  @IsOptional()
  @Matches(DATE, { message: `received_date ${DATE_MSG}` })
  received_date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(3)
  currency_code?: string;
}

export class AllocationDto {
  @IsUUID()
  cycle_id!: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  amount!: number;
}

export class AllocatePayoutDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => AllocationDto)
  allocations!: AllocationDto[];
}

export class ClassifyResidualDto {
  @IsIn(['bank_transfer_fee', 'rounding', 'platform_short_payment'])
  classification!: 'bank_transfer_fee' | 'rounding' | 'platform_short_payment';

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  amount!: number;

  @IsString()
  @MinLength(3)
  @MaxLength(300)
  note!: string;
}

export class AgingQueryDto {
  @IsOptional()
  @Matches(DATE, { message: `as_of ${DATE_MSG}` })
  as_of?: string;

  @IsOptional()
  @IsUUID()
  provider_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

export class ReportQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  provider_id?: string;

  @Matches(DATE, { message: `from ${DATE_MSG}` })
  from!: string;

  @Matches(DATE, { message: `to ${DATE_MSG}` })
  to!: string;
}

/* ------------------------------ tax + settings ----------------------------- */

export class SetTaxRoleDto {
  @IsIn(['agent', 'reseller', 'none'])
  role!: 'agent' | 'reseller' | 'none';

  @Matches(DATE, { message: `effective_from ${DATE_MSG}` })
  effective_from!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2)
  country_code?: string;
}

export class TaxInvoiceResultDto {
  @IsIn(['submitted', 'accepted', 'rejected', 'submission_failed'])
  status!: 'submitted' | 'accepted' | 'rejected' | 'submission_failed';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  document_ref?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  error?: string;
}

export class ListTaxInvoicesQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  provider_id?: string;

  @IsOptional()
  @IsString()
  status?: string;
}

export class UpdateOpsSettingsDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(120)
  grace_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(120)
  safety_margin_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(240)
  default_prep_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(240)
  default_eta_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10)
  max_attempts?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  cash_tolerance?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  rounding_tolerance?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  dispute_approval_threshold?: number;

  @IsOptional()
  @IsInt()
  @Min(100)
  @Max(20000)
  batch_radius_m?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(240)
  batch_window_minutes?: number;

  @IsOptional()
  @IsBoolean()
  allow_early_dispatch?: boolean;

  @IsOptional()
  @IsIn(['manual', 'assisted'])
  dispatch_mode?: 'manual' | 'assisted';

  @IsOptional()
  @IsInt()
  @Min(30)
  @Max(3600)
  platform_accept_timeout_seconds?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  weekend_days?: number[];
}

export class HolidayDto {
  @Matches(DATE, { message: `holiday_date ${DATE_MSG}` })
  holiday_date!: string;

  @IsString()
  @MaxLength(150)
  name!: string;
}

export class RawPayloadDto {
  @IsObject()
  payload!: Record<string, unknown>;
}
