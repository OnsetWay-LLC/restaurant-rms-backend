import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

import { PageQueryDto } from '../common/sal-paging';
import {
  COUNTER_KEYS,
  PAYMENT_METHODS,
  RESET_FREQUENCIES,
} from '../sales.constants';

export class UpsertVoucherTypeDto {
  @IsString()
  @Matches(/^[A-Z0-9_]{2,30}$/)
  code!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name!: string;

  @IsIn(['receipt', 'payment'])
  direction!: 'receipt' | 'payment';

  @IsString()
  @Matches(/^[A-Z0-9]{1,10}$/)
  numbering_prefix!: string;

  @IsIn(RESET_FREQUENCIES)
  reset_frequency!: (typeof RESET_FREQUENCIES)[number];

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  auto_approve_max_amount!: number;

  @IsIn(COUNTER_KEYS)
  counter_mapping_key!: (typeof COUNTER_KEYS)[number];

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class CreateReceiptDto {
  @IsUUID()
  customer_id!: string;

  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  voucher_type_code?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  voucher_date?: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  amount!: number;

  /* must be the branch currency */
  @IsOptional()
  @IsString()
  @MaxLength(3)
  currency_code?: string;

  @IsIn(PAYMENT_METHODS)
  payment_method!: (typeof PAYMENT_METHODS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  cheque_no?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  cheque_bank?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  cheque_drawer?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  cheque_due_date?: string;

  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(100)
  client_generated_id?: string;
}

export class UpdateReceiptDto {
  @IsOptional()
  @IsDateString({ strict: true })
  voucher_date?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  amount?: number;

  @IsOptional()
  @IsIn(PAYMENT_METHODS)
  payment_method?: (typeof PAYMENT_METHODS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  cheque_no?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  cheque_bank?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  cheque_drawer?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  cheque_due_date?: string;
}

export class ChequeActionDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  replaced_by_cheque_no?: string;
}

export class CreatePaymentVoucherDto {
  @IsUUID()
  customer_id!: string;

  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  voucher_type_code?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  voucher_date?: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  amount!: number;

  @IsOptional()
  @IsString()
  @MaxLength(3)
  currency_code?: string;

  @IsIn(PAYMENT_METHODS)
  payment_method!: (typeof PAYMENT_METHODS)[number];

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  /* refund of the unused credit of a posted credit note */
  @IsOptional()
  @IsUUID()
  credit_note_id?: string;

  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(100)
  client_generated_id?: string;
}

export class ListVouchersQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  status?: string;

  @IsOptional()
  @IsIn(PAYMENT_METHODS)
  payment_method?: (typeof PAYMENT_METHODS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(20)
  cheque_status?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  from?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  q?: string;
}
