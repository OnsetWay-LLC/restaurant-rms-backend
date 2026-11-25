import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class CreateCostCenterDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  parent_id?: string;

  @IsString()
  @MaxLength(40)
  code!: string;

  @IsString()
  @MaxLength(200)
  name_ar!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_en?: string;
}

export class UpdateCostCenterDto {
  @IsOptional()
  @IsString()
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

export class ListCostCentersQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['active', 'inactive'])
  status?: 'active' | 'inactive';

  @IsOptional()
  @IsIn(['tree', 'flat'])
  view?: 'tree' | 'flat';
}

export class SetCostCenterDefaultDto {
  @IsUUID()
  account_id!: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsUUID()
  cost_center_id!: string;
}

export class ApplyDefaultsDto {
  @Matches(DATE_RE, { message: 'from must be YYYY-MM-DD' })
  from!: string;

  @Matches(DATE_RE, { message: 'to must be YYYY-MM-DD' })
  to!: string;
}

export class TagLineDto {
  @IsInt()
  @Min(1)
  line_no!: number;

  /* null clears the cost centre of the line */
  @IsOptional()
  @IsUUID()
  cost_center_id?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  dimension_1?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  dimension_2?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  project_code?: string;
}

export class TagEntryLinesDto {
  @IsUUID()
  entry_id!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => TagLineDto)
  tags!: TagLineDto[];
}

export class CostCenterReportQueryDto {
  @Matches(DATE_RE, { message: 'from must be YYYY-MM-DD' })
  from!: string;

  @Matches(DATE_RE, { message: 'to must be YYYY-MM-DD' })
  to!: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  cost_center_id?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  include_children?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  include_inactive?: string;

  @IsOptional()
  @IsIn(['cost_center', 'cost_center_account'])
  group_by?: 'cost_center' | 'cost_center_account';

  @IsOptional()
  @IsIn(['json', 'csv'])
  format?: 'json' | 'csv';
}

export class CostCenterLinesQueryDto {
  @Matches(DATE_RE, { message: 'from must be YYYY-MM-DD' })
  from!: string;

  @Matches(DATE_RE, { message: 'to must be YYYY-MM-DD' })
  to!: string;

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
