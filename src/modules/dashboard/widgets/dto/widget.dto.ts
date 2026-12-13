import { IsOptional, IsString, IsUUID } from 'class-validator';

/* from / to only matter for finance (results) and customers (new in period) */
export class WidgetQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;
}
