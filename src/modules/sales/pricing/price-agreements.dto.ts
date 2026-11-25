import {
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsUUID,
  Min,
} from 'class-validator';

import { PageQueryDto } from '../common/sal-paging';

export class CreatePriceAgreementDto {
  @IsUUID()
  customer_id!: string;

  @IsUUID()
  item_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  agreed_price!: number;

  @IsDateString({ strict: true })
  valid_from!: string;

  @IsOptional()
  @IsDateString({ strict: true })
  valid_to?: string;
}

export class ListPriceAgreementsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsUUID()
  item_id?: string;

  @IsOptional()
  @IsIn(['active', 'pending_approval', 'expired', 'cancelled'])
  status?: 'active' | 'pending_approval' | 'expired' | 'cancelled';
}

export class ResolvePriceQueryDto {
  @IsUUID()
  customer_id!: string;

  @IsUUID()
  item_id!: string;

  @IsOptional()
  @IsDateString({ strict: true })
  date?: string;
}
