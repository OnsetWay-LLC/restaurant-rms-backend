import { Type } from 'class-transformer';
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
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { PageQueryDto } from '../common/sal-paging';
import { BILLING_SCHEDULES } from '../sales.constants';

export class MilestoneDto {
  @IsString()
  @MaxLength(100)
  milestone_ref!: string;

  @IsString()
  @MaxLength(300)
  description!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  amount!: number;

  @IsOptional()
  @IsDateString({ strict: true })
  due_date?: string;
}

export class CreateContractDto {
  @IsUUID()
  customer_id!: string;

  @IsUUID()
  branch_id!: string;

  /* the operational catering contract in CTR */
  @IsUUID()
  external_operational_contract_id!: string;

  /* the accountant's attestation, needed while CTR cannot be read */
  @IsOptional()
  @IsBoolean()
  ctr_verified?: boolean;

  @IsIn(BILLING_SCHEDULES)
  billing_schedule!: (typeof BILLING_SCHEDULES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(300)
  billing_description?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  billing_amount?: number;

  /* monthly: the day of the month, 1-28 */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(28)
  billing_day?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  tax_group_code?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  payment_terms_days?: number;

  @IsDateString({ strict: true })
  start_date!: string;

  @IsOptional()
  @IsDateString({ strict: true })
  end_date?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => MilestoneDto)
  milestones?: MilestoneDto[];
}

export class GenerateInvoiceDto {
  /* monthly contracts: YYYY-MM (default: the next period to bill) */
  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/)
  billing_period?: string;

  /* milestone contracts */
  @IsOptional()
  @IsUUID()
  milestone_id?: string;
}

export class MilestoneEventDto {
  @IsString()
  @MaxLength(100)
  milestone_ref!: string;

  @IsIn(['completed', 'blocked'])
  event!: 'completed' | 'blocked';
}

export class ListContractsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['active', 'completed', 'cancelled'])
  status?: 'active' | 'completed' | 'cancelled';
}
