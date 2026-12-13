import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

import { BuilderSelectionDto } from '../../../../menu/dto/builder.dto';
import { MealSelectionDto } from '../../../../menu/dto/meal.dto';
import { KIOSK_PAYMENT_METHODS } from '../../qr.constants';
import { KIOSK_ORDER_TYPES } from '../kiosk.constants';

export class KioskModifierDto {
  @IsUUID()
  group_id!: string;

  @IsUUID()
  option_id!: string;
}

export class KioskLineDto {
  /* a meal has combo_id instead of item_id */
  @ValidateIf((o: KioskLineDto) => o.combo_id === undefined)
  @IsUUID()
  item_id!: string;

  /* E8: a meal (combo v2) */
  @IsOptional()
  @IsUUID()
  combo_id?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => MealSelectionDto)
  combo?: MealSelectionDto;

  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(99)
  quantity!: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => KioskModifierDto)
  modifiers?: KioskModifierDto[];

  /* E3: a "build your order" line */
  @IsOptional()
  @ValidateNested()
  @Type(() => BuilderSelectionDto)
  builder?: BuilderSelectionDto;
}

export class CreateKioskOrderDto {
  @IsIn(KIOSK_ORDER_TYPES)
  order_type!: (typeof KIOSK_ORDER_TYPES)[number];

  /* the name the customer typed for the pick-up call (optional) */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  name?: string;

  @IsIn(KIOSK_PAYMENT_METHODS)
  payment!: (typeof KIOSK_PAYMENT_METHODS)[number];

  /* an empty / missing cart answers 422 KIOSK_CART_EMPTY (not 400) */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(60)
  @ValidateNested({ each: true })
  @Type(() => KioskLineDto)
  lines?: KioskLineDto[];
}

export class RetryKioskPaymentDto {
  /* default card; counter = give up on the card and pay at the cashier (when enabled) */
  @IsOptional()
  @IsIn(KIOSK_PAYMENT_METHODS)
  payment?: (typeof KIOSK_PAYMENT_METHODS)[number];
}

/* staff: the card terminal result when the terminal bridge / the cashier reports it */
export class KioskCardResultDto {
  @IsIn(['approved', 'declined'])
  result!: 'approved' | 'declined';

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(100)
  txn_ref?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  auth_code?: string;

  @IsOptional()
  @IsIn(['visa', 'mastercard', 'amex', 'mada', 'other'])
  card_brand?: string;

  /* the last 4 digits ONLY, never the full number */
  @IsOptional()
  @Matches(/^\d{4}$/)
  card_last4?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reason?: string;
}

/* X1_REMAINING: the manager refunded the card at the terminal / provider by hand */
export class KioskRefundResolveDto {
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  note!: string;
}

export class KioskStaffCancelDto {
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  reason!: string;
}

export class ListKioskOrdersQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsIn(['awaiting_payment', 'confirmed', 'payment_declined', 'cancelled'])
  status?: string;

  /* X1_REMAINING: only orders whose card was approved after the cancel */
  @IsOptional()
  @IsIn(['pending', 'refunded', 'manual_required', 'failed', 'resolved', 'any'])
  refund_status?: string;

  @IsOptional()
  @Type(() => Number)
  @Min(1)
  @Max(200)
  limit?: number;
}

export class UpdateKioskDeviceDto {
  /* the id of the card reader at this kiosk in the provider's system; null clears it */
  @IsOptional()
  @Matches(/^[A-Za-z0-9_.:-]{1,100}$/)
  card_device_ref?: string | null;
}

export class VisitsQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;
}
