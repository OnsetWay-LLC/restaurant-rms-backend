import { IsDateString, IsOptional, IsUUID } from 'class-validator';

export class InTransitQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  item_id?: string;
}

export class BatchTraceQueryDto {
  @IsUUID()
  batch_id!: string;
}

export class PerformanceQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsDateString()
  date_from?: string;

  @IsOptional()
  @IsDateString()
  date_to?: string;
}
