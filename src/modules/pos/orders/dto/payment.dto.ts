import { Type } from 'class-transformer';
import {
  IsBoolean,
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
  MinLength,
} from 'class-validator';

export const PAYMENT_METHODS = [
  'cash',
  'card',
  'wallet',
  'voucher',
  'credit',
  'on_account',
  'bank_transfer',
  'cheque',
  'loyalty_points',
  'gift_card',
] as const;

export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export class CreatePaymentDto {
  /* the terminal the money is taken on: its open shift and cash session */
  @IsUUID()
  terminal_id!: string;

  @IsIn(PAYMENT_METHODS)
  method!: PaymentMethod;

  /* cash: what the customer handed over (change is worked out) */
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(99999999)
  amount!: number;

  /* B4: tips are individual; outside the tax and the bill */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(99999999)
  tip_amount?: number;

  @IsOptional()
  @IsUUID()
  tip_user_id?: string;

  /* card authorization code, wallet transaction, bank transfer reference */
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(100)
  reference?: string;

  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  client_generated_id?: string;

  /* cheque: details of the paper (method = cheque) */
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  cheque_no?: string;

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  bank_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  drawer_name?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  due_date?: string;

  /* on account / cheque risk (E4): a manager PIN approves the exception */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4,8}$/)
  approver_pin?: string;

  /* D1: the equal-split share this payment settles */
  @IsOptional()
  @IsUUID()
  share_id?: string;

  /* loyalty_points: points to spend (the value is worked out; `amount` is informational) */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100000000)
  points?: number;

  /* loyalty_points: identity check of the customer (PIN or last 4 digits of the phone) */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4,6}$/)
  loyalty_pin?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}$/)
  phone_last4?: string;

  /* gift_card: card number (scanned code) and PIN; `amount` is what is asked from the card */
  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(40)
  gift_card_code?: string;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(20)
  gift_card_pin?: string;

  /* B25: on_account for a corporate customer (SAL id) and its purchase order number */
  @IsOptional()
  @IsUUID()
  sales_customer_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  po_number?: string;

  /* B19: short alias of gift_card_pin used by the till */
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(20)
  pin?: string;
}

/* preview of a points redemption for the till */
export class PreviewRedemptionDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100000000)
  points?: number;
}

export class ChequeActionDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;

  /* replaced: the number of the cheque that replaces it */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  replaced_by_cheque_no?: string;
}

export class ListChequesQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn([
    'received',
    'pending_deposit',
    'deposited',
    'cleared',
    'bounced',
    'replaced',
    'written_off',
  ])
  status?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class SetCreditLimitDto {
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(99999999)
  credit_limit!: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class ListInvoicesQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  business_date?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class SetRevenueClassDto {
  @IsIn(['food', 'beverage'])
  revenue_class!: 'food' | 'beverage';
}

/* B4: GET /pos/revenue-classes/items?ids=a,b,c (at most 200 ids) */
export class RevenueClassItemsQueryDto {
  @Matches(/^[0-9a-fA-F-]{36}(,[0-9a-fA-F-]{36}){0,199}$/, {
    message: 'ids must be up to 200 comma-separated UUIDs',
  })
  ids!: string;
}
