import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDefined,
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
  ValidateNested,
} from 'class-validator';

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MESSAGE = 'must be a date in the form YYYY-MM-DD';
const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,29}$/;
const CODE_MESSAGE =
  'code: 1-30 letters, digits, dot, dash or underscore, starting with a letter or digit';

export const POLICY_TYPES = [
  'number',
  'percent',
  'money',
  'boolean',
  'string',
  'json',
] as const;
export type PolicyType = (typeof POLICY_TYPES)[number];

export const IC_TYPES = [
  'inventory_transfer',
  'cash_transfer',
  'shared_service',
] as const;
export type IntercompanyType = (typeof IC_TYPES)[number];

export const CONTRACT_TYPES = [
  'company_owned',
  'franchise',
  'managed_third_party',
] as const;

const MODULE_CODE_RE = /^[A-Z][A-Z0-9_]{1,19}$/;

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

/* ------------------------------ settings ------------------------------ */

export class UpdateOrgSettingsDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(720)
  account_request_sla_hours?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  activation_notice_days?: number;

  @IsOptional()
  @IsBoolean()
  enforce_activation?: boolean;

  @IsOptional()
  @IsBoolean()
  ic_auto_reconcile?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(28)
  ic_reconcile_day?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  ic_variance_tolerance?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  tax_identity_notice_days?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200)
  max_dimensions?: number;

  /* Z2_FIN BR-ORG-13: the company period closes only after every branch */
  @IsOptional()
  @IsBoolean()
  hierarchical_close_enforced?: boolean;

  /* Z2_FIN: a reopen window longer than this is rejected / flagged overdue */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  period_reopen_max_days?: number;
}

/* --------------------------- account requests ------------------------- */

export class CreateAccountRequestDto {
  @IsUUID()
  requesting_branch_id!: string;

  @IsUUID()
  proposed_parent_account_id!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  proposed_name_ar!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  proposed_name_en?: string;

  @IsOptional()
  @IsIn(['debit', 'credit'])
  proposed_normal_balance?: 'debit' | 'credit';

  @IsOptional()
  @IsIn(['balance_sheet', 'income_statement'])
  proposed_statement?: 'balance_sheet' | 'income_statement';

  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  purpose!: string;
}

export class ApproveAccountRequestDto {
  /* confirm the approval although an account with the same name exists */
  @IsOptional()
  @IsBoolean()
  confirm_similar?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class RejectAccountRequestDto {
  /* required; checked in the service so the answer is 422 */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

export class ListAccountRequestsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(['pending_approval', 'approved', 'rejected', 'cancelled'])
  status?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

/* -------------------------------- policies ---------------------------- */

export class CreatePolicyDto {
  @IsString()
  @Matches(/^[a-z][a-z0-9_.]{2,99}$/, {
    message:
      'policy_key: 3-100 lower-case letters, digits, dot or underscore, starting with a letter',
  })
  policy_key!: string;

  @IsIn(POLICY_TYPES)
  policy_type!: PolicyType;

  @IsDefined()
  value!: unknown;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `effective_from ${DAY_MESSAGE}` })
  effective_from?: string;
}

export class UpdatePolicyDto {
  @IsDefined()
  value!: unknown;

  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `effective_from ${DAY_MESSAGE}` })
  effective_from?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class PolicyBranchQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `at ${DAY_MESSAGE}` })
  at?: string;
}

export class PolicyTimelineQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

export class PolicyAuditQueryDto extends PageQueryDto {
  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `from ${DAY_MESSAGE}` })
  from?: string;

  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `to ${DAY_MESSAGE}` })
  to?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  key?: string;
}

export class CreateOverrideDto {
  @IsUUID()
  branch_id!: string;

  @IsDefined()
  override_value!: unknown;

  /* required; checked in the service so the answer is 422 */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;

  @Matches(ISO_DAY_RE, { message: `effective_from ${DAY_MESSAGE}` })
  effective_from!: string;

  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `expires_at ${DAY_MESSAGE}` })
  expires_at?: string;

  @IsOptional()
  @IsBoolean()
  include_descendants?: boolean;
}

export class DecideOverrideDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class RejectOverrideDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

export class ExtendOverrideDto {
  @Matches(ISO_DAY_RE, { message: `expires_at ${DAY_MESSAGE}` })
  expires_at!: string;
}

/* ------------------------------ cost centres -------------------------- */

export class CreateCostCenterDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  parent_cost_center_id?: string;

  @IsString()
  @Matches(CODE_RE, { message: CODE_MESSAGE })
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name_ar!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_en?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

export class UpdateCostCenterDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_en?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsIn(['active', 'inactive'])
  status?: 'active' | 'inactive';
}

export class ListCostCentersQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['active', 'inactive'])
  status?: 'active' | 'inactive';

  @IsOptional()
  @IsIn(['true', 'false'])
  tree?: string;
}

/* ------------------------------- dimensions --------------------------- */

export class CreateDimensionDto {
  @IsString()
  @Matches(CODE_RE, { message: CODE_MESSAGE })
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name_ar!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_en?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

export class UpdateDimensionDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_en?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsIn(['active', 'inactive'])
  status?: 'active' | 'inactive';
}

export class CreateDimensionValueDto {
  @IsOptional()
  @IsUUID()
  parent_value_id?: string;

  @IsString()
  @Matches(CODE_RE, { message: CODE_MESSAGE })
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name_ar!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_en?: string;
}

export class UpdateDimensionValueDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_en?: string;

  @IsOptional()
  @IsIn(['active', 'inactive'])
  status?: 'active' | 'inactive';
}

export class SetDimensionTagsDto {
  @IsString()
  @Matches(/^[a-z][a-z0-9_]{1,39}$/, {
    message: 'entity_type: lower-case letters, digits and underscore',
  })
  entity_type!: string;

  @IsUUID()
  entity_id!: string;

  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID('all', { each: true })
  value_ids!: string[];
}

export class ListTagsQueryDto {
  @IsString()
  @MaxLength(40)
  entity_type!: string;

  @IsUUID()
  entity_id!: string;
}

/* ------------------------------ intercompany -------------------------- */

export class CreateIntercompanyDto {
  @IsUUID()
  from_branch_id!: string;

  @IsUUID()
  to_branch_id!: string;

  /* money as a string with up to 4 decimals (validated in the service) */
  @IsString()
  @MaxLength(30)
  amount!: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z]{3}$/, { message: 'currency_code: 3 letters' })
  currency_code?: string;

  @IsIn(IC_TYPES)
  transaction_type!: IntercompanyType;

  /* credited in the book of from_branch (cash, inventory, service revenue) */
  @IsUUID()
  from_account_id!: string;

  /* debited in the book of to_branch (cash, inventory, service expense) */
  @IsUUID()
  to_account_id!: string;

  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `entry_date ${DAY_MESSAGE}` })
  entry_date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

export class ListIntercompanyQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['pending_posting', 'posted', 'failed', 'reversed'])
  status?: string;

  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `from ${DAY_MESSAGE}` })
  from?: string;

  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `to ${DAY_MESSAGE}` })
  to?: string;
}

export class ReverseIntercompanyDto {
  /* required; checked in the service so the answer is 422 */
  @IsOptional()
  @IsString()
  @MaxLength(400)
  reason?: string;
}

export class RunReconciliationDto {
  @Matches(ISO_DAY_RE, { message: `period_start ${DAY_MESSAGE}` })
  period_start!: string;

  @Matches(ISO_DAY_RE, { message: `period_end ${DAY_MESSAGE}` })
  period_end!: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  branch_ids?: string[];
}

export class ResolveReconciliationDto {
  /* required; checked in the service so the answer is 422 */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;

  @IsOptional()
  @IsUUID()
  adjustment_entry_id?: string;
}

export class ListReconciliationsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(['reconciled', 'variance_flagged', 'resolved'])
  status?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `from ${DAY_MESSAGE}` })
  from?: string;

  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `to ${DAY_MESSAGE}` })
  to?: string;
}

/* ------------------------------ consolidation ------------------------- */

export class RunConsolidationDto {
  @Matches(ISO_DAY_RE, { message: `period_start ${DAY_MESSAGE}` })
  period_start!: string;

  @Matches(ISO_DAY_RE, { message: `period_end ${DAY_MESSAGE}` })
  period_end!: string;

  @IsIn(['draft', 'posted'])
  mode!: 'draft' | 'posted';

  /* sub-consolidation: an explicit group of branches */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @IsUUID('all', { each: true })
  branch_ids?: string[];

  /* sub-consolidation: a branch and everything under it on period_end */
  @IsOptional()
  @IsUUID()
  root_branch_id?: string;

  /* re-run of a period already consolidated as posted -> new version */
  @IsOptional()
  @IsBoolean()
  confirm_new_version?: boolean;

  /*
   * O1 (FR-ORG-003): owned (default) = company_owned + managed_third_party,
   * franchise = franchisees only, all = everything. Ignored when
   * branch_ids is given (an explicit list is taken as it is).
   */
  @IsOptional()
  @IsIn(['owned', 'all', 'franchise'])
  ownership_scope?: 'owned' | 'all' | 'franchise';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class ListConsolidationQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(['draft', 'posted'])
  mode?: string;

  @IsOptional()
  @IsIn(['completed', 'superseded'])
  status?: string;
}

export class ExportConsolidationQueryDto {
  @IsOptional()
  @IsIn(['csv', 'json'])
  format?: 'csv' | 'json';
}

/* -------------------------------- activation -------------------------- */

export class CreateActivationDto {
  @IsUUID()
  branch_id!: string;

  @IsString()
  @Matches(MODULE_CODE_RE, {
    message: 'module_code: upper-case letters, digits or underscore (2-20)',
  })
  module_code!: string;

  @Matches(ISO_DAY_RE, { message: `activated_from ${DAY_MESSAGE}` })
  activated_from!: string;

  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `activated_to ${DAY_MESSAGE}` })
  activated_to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class BulkActivationDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @IsUUID('all', { each: true })
  branch_ids!: string[];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @Matches(MODULE_CODE_RE, { each: true, message: 'module_code is invalid' })
  module_codes!: string[];

  @Matches(ISO_DAY_RE, { message: `activated_from ${DAY_MESSAGE}` })
  activated_from!: string;

  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `activated_to ${DAY_MESSAGE}` })
  activated_to?: string;
}

export class UpdateActivationDto {
  /* the new end date; send "" to make the activation open ended */
  @IsOptional()
  @IsString()
  @MaxLength(10)
  activated_to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class ListActivationsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @Matches(MODULE_CODE_RE, { message: 'module_code is invalid' })
  module_code?: string;

  @IsOptional()
  @IsIn(['active', 'expired', 'revoked'])
  status?: string;
}

export class PostingGuardQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsString()
  @Matches(MODULE_CODE_RE, { message: 'module_code is invalid' })
  module_code!: string;

  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `date ${DAY_MESSAGE}` })
  date?: string;
}

/* -------------------------------- restructure ------------------------- */

export class RestructureBranchDto {
  @IsUUID()
  new_parent_branch_id!: string;

  @Matches(ISO_DAY_RE, { message: `effective_date ${DAY_MESSAGE}` })
  effective_date!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class LinkingRuleDto {
  @IsIn(CONTRACT_TYPES)
  parent_contract_type!: string;

  @IsIn(CONTRACT_TYPES)
  child_contract_type!: string;

  @IsBoolean()
  is_allowed!: boolean;
}

export class UpdateLinkingRulesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => LinkingRuleDto)
  rules!: LinkingRuleDto[];
}

/* ------------------------------ tax identity -------------------------- */

export class CreateTaxIdentityDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  legal_name!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  tax_registration_no!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  commercial_registration_no?: string;

  @IsString()
  @Matches(/^[A-Za-z]{2}$/, { message: 'country_code: 2 letters (JO, SA...)' })
  country_code!: string;

  @Matches(ISO_DAY_RE, { message: `valid_from ${DAY_MESSAGE}` })
  valid_from!: string;

  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `valid_to ${DAY_MESSAGE}` })
  valid_to?: string;
}

export class UpdateTaxIdentityDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  legal_name?: string;

  /* "" re-opens the end date */
  @IsOptional()
  @IsString()
  @MaxLength(10)
  valid_to?: string;
}

export class ActiveTaxIdentityQueryDto {
  @IsOptional()
  @Matches(ISO_DAY_RE, { message: `date ${DAY_MESSAGE}` })
  date?: string;
}

export class ExpiringTaxIdentityQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  days?: number;
}

/* ------------------- hierarchical period close (Z2_FIN) ---------------- */

export class ListPeriodClosuresQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2200)
  fiscal_year?: number;

  @IsOptional()
  @IsUUID()
  period_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['open', 'closed', 'reopened'])
  status?: 'open' | 'closed' | 'reopened';
}

export class PeriodTreeQueryDto {
  @IsUUID()
  period_id!: string;
}

export class ClosePeriodBranchDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  /* close although draft / pending entries exist (they stay in the period) */
  @IsOptional()
  @IsBoolean()
  override_pending?: boolean;
}

export class ReopenPeriodBranchDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @Matches(ISO_DAY_RE, { message: `expected_close_date ${DAY_MESSAGE}` })
  expected_close_date!: string;

  /* also reopen the closed parents above (and the company period) */
  @IsOptional()
  @IsBoolean()
  cascade?: boolean;
}
