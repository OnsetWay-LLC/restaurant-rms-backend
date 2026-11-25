import {
  IsDateString,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

import { PageQueryDto } from '../common/sal-paging';

export class StatementQueryDto {
  @IsOptional()
  @IsDateString({ strict: true })
  date_from?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  date_to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(3)
  currency_code?: string;
}

export class StatementExportQueryDto extends StatementQueryDto {
  @IsOptional()
  @IsIn(['csv', 'xlsx'])
  format?: 'csv' | 'xlsx';
}

export class SendStatementDto extends StatementQueryDto {
  /* default: the primary contact of the customer */
  @IsOptional()
  @IsEmail()
  @MaxLength(150)
  email?: string;

  /* attachment format, csv when omitted */
  @IsOptional()
  @IsIn(['csv', 'xlsx'])
  format?: 'csv' | 'xlsx';
}

export class AgingQueryDto extends PageQueryDto {
  @IsOptional()
  @IsDateString({ strict: true })
  as_of?: string;

  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(3)
  currency_code?: string;

  @IsOptional()
  @IsUUID()
  collector_id?: string;
}

export class AnalyticsQueryDto {
  @IsDateString({ strict: true })
  date_from!: string;

  @IsDateString({ strict: true })
  date_to!: string;

  @IsOptional()
  @IsDateString({ strict: true })
  compare_from?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  compare_to?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  sales_rep_id?: string;
}
