import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/* money: up to 3 decimals (JOD), always a string */
const MONEY = /^\d{1,12}(\.\d{1,3})?$/;
const MONEY_MSG = 'must be a positive amount with at most 3 decimals';

export class CreateGiftCardTypeDto {
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name!: string;

  @IsOptional()
  @Matches(MONEY, { message: `face_value ${MONEY_MSG}` })
  face_value?: string;

  @IsOptional()
  @Matches(MONEY, { message: `min_amount ${MONEY_MSG}` })
  min_amount?: string;

  @IsOptional()
  @Matches(MONEY, { message: `max_amount ${MONEY_MSG}` })
  max_amount?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(120)
  validity_months!: number;

  @IsOptional()
  @IsBoolean()
  reloadable?: boolean;

  @IsOptional()
  @IsBoolean()
  pin_required?: boolean;
}

export class UpdateGiftCardTypeDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @Matches(MONEY, { message: `face_value ${MONEY_MSG}` })
  face_value?: string;

  @IsOptional()
  @Matches(MONEY, { message: `min_amount ${MONEY_MSG}` })
  min_amount?: string;

  @IsOptional()
  @Matches(MONEY, { message: `max_amount ${MONEY_MSG}` })
  max_amount?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(120)
  validity_months?: number;

  @IsOptional()
  @IsBoolean()
  reloadable?: boolean;

  @IsOptional()
  @IsBoolean()
  pin_required?: boolean;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class IssueGiftCardDto {
  @IsUUID()
  type_id!: string;

  @Matches(MONEY, { message: `amount ${MONEY_MSG}` })
  amount!: string;

  @IsIn(['cash', 'card', 'bank_transfer', 'promo'])
  method!: 'cash' | 'card' | 'bank_transfer' | 'promo';

  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  terminal_id?: string;

  @IsOptional()
  @IsUUID()
  buyer_customer_id?: string;

  @IsOptional()
  @IsUUID()
  recipient_customer_id?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class ActivateGiftCardDto {
  @Matches(MONEY, { message: `amount ${MONEY_MSG}` })
  amount!: string;

  @IsIn(['cash', 'card', 'bank_transfer', 'promo'])
  method!: 'cash' | 'card' | 'bank_transfer' | 'promo';

  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  terminal_id?: string;

  @IsOptional()
  @IsUUID()
  buyer_customer_id?: string;

  @IsOptional()
  @IsUUID()
  recipient_customer_id?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class ReloadGiftCardDto {
  @Matches(MONEY, { message: `amount ${MONEY_MSG}` })
  amount!: string;

  @IsIn(['cash', 'card', 'bank_transfer', 'promo'])
  method!: 'cash' | 'card' | 'bank_transfer' | 'promo';

  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  terminal_id?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class BalanceInquiryDto {
  @IsString()
  @MinLength(12)
  @MaxLength(40)
  card_number!: string;

  @IsOptional()
  @IsString()
  @MaxLength(12)
  pin?: string;
}

export class CardReasonDto {
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

export class VoidGiftCardDto extends CardReasonDto {
  @IsOptional()
  @IsUUID()
  terminal_id?: string;
}

export class CashRefundDto extends CardReasonDto {
  @IsUUID()
  branch_id!: string;

  @IsUUID()
  terminal_id!: string;
}

export class ExtendGiftCardDto extends CardReasonDto {
  @IsDateString()
  new_expires_at!: string;
}

export class CreateGiftCardBatchDto {
  @IsUUID()
  type_id!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5000)
  quantity!: number;
}

export class ListGiftCardsQueryDto {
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

  @IsOptional()
  @IsIn([
    'issued',
    'active',
    'partially_used',
    'depleted',
    'expired',
    'voided',
    'blocked',
  ])
  status?: string;

  @IsOptional()
  @IsUUID()
  type_id?: string;

  @IsOptional()
  @IsUUID()
  batch_id?: string;

  @IsOptional()
  @Matches(/^\d{4}$/)
  last4?: string;
}
