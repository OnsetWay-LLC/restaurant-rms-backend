import { IsOptional, IsString, IsUUID } from 'class-validator';

/*
 * from / to are plain strings on purpose: a value that is not a real day
 * answers 422 DASHBOARD_RANGE_INVALID (not the generic validation 400).
 */
export class OverviewQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;

  @IsOptional()
  @IsString()
  compare?: string;
}
