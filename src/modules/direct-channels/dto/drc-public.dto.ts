import { BuilderSelectionDto } from '../../menu/dto/builder.dto';
import { MealSelectionDto } from '../../menu/dto/meal.dto';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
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
  ValidateIf,
  ValidateNested,
} from 'class-validator';

import { VISIT_SOURCES } from '../../pos/qr/qr-visits.service';
import {
  CUSTOMER_CHANNELS,
  CUSTOMER_ORDER_TYPES,
  MENU_CHANNELS,
} from '../drc.constants';

/* ---------------- menu ---------------- */

export class PublicMenuQueryDto {
  @IsOptional()
  @IsIn(MENU_CHANNELS)
  channel?: (typeof MENU_CHANNELS)[number];

  /* search text over names (every menu language) */
  @IsOptional() @IsString() @MaxLength(60) q?: string;

  @IsOptional() @IsUUID() category_id?: string;

  /* comma separated allergen codes to hide, e.g. "milk,nuts" */
  @IsOptional() @IsString() @MaxLength(200) exclude_allergens?: string;

  /* false = hide items that are not available now */
  @IsOptional() @IsIn(['true', 'false']) include_unavailable?: string;

  /* Q1: where the printed QR hangs (counted in the "menu visits" report); sending it also gives the QR view */
  @IsOptional() @IsIn(VISIT_SOURCES) src?: (typeof VISIT_SOURCES)[number];
}

/* ---------------- auth ---------------- */

export class OtpRequestDto {
  @IsString()
  @MinLength(7)
  @MaxLength(20)
  phone!: string;

  @IsOptional()
  @IsIn(['ar', 'en'])
  locale?: string;
}

export class OtpVerifyDto {
  @IsString()
  @MinLength(7)
  @MaxLength(20)
  phone!: string;

  @IsString()
  @Matches(/^[0-9]{6}$/)
  code!: string;

  @IsOptional()
  @IsIn(CUSTOMER_CHANNELS)
  channel?: (typeof CUSTOMER_CHANNELS)[number];
  @IsOptional() @IsString() @MaxLength(64) device_id?: string;

  /* only for a phone that has no account yet (registration) */
  @IsOptional() @IsString() @MinLength(2) @MaxLength(150) name?: string;
  @IsOptional() @IsBoolean() consent_given?: boolean;

  /* the guest session whose open cart should move to the new session */
  @IsOptional() @IsString() @MaxLength(80) merge_guest_token?: string;
}

export class GuestSessionDto {
  @IsOptional()
  @IsIn(CUSTOMER_CHANNELS)
  channel?: (typeof CUSTOMER_CHANNELS)[number];
  @IsOptional() @IsString() @MaxLength(64) device_id?: string;
}

export class RefreshDto {
  @IsString()
  @MaxLength(80)
  refresh_token!: string;
}

/* ---------------- address / cart ---------------- */

export class AddressDto {
  @IsOptional() @IsString() @MaxLength(30) label?: string;

  @IsString() @MinLength(2) @MaxLength(200) line1!: string;
  @IsOptional() @IsString() @MaxLength(200) line2?: string | null;
  @IsOptional() @IsString() @MaxLength(100) city?: string | null;
  @IsOptional() @IsString() @MaxLength(100) area?: string | null;
  @IsOptional() @IsString() @MaxLength(100) building?: string | null;
  @IsOptional() @IsString() @MaxLength(300) notes?: string | null;

  /* BR-DRC-05: the coordinates are mandatory */
  @IsNumber({ maxDecimalPlaces: 7 }) @Min(-90) @Max(90) latitude!: number;
  @IsNumber({ maxDecimalPlaces: 7 }) @Min(-180) @Max(180) longitude!: number;
}

export class UpdateAddressDto {
  @IsOptional() @IsString() @MaxLength(30) label?: string;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(200) line1?: string;
  @IsOptional() @IsString() @MaxLength(200) line2?: string | null;
  @IsOptional() @IsString() @MaxLength(100) city?: string | null;
  @IsOptional() @IsString() @MaxLength(100) area?: string | null;
  @IsOptional() @IsString() @MaxLength(100) building?: string | null;
  @IsOptional() @IsString() @MaxLength(300) notes?: string | null;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 7 })
  @Min(-90)
  @Max(90)
  latitude?: number;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 7 })
  @Min(-180)
  @Max(180)
  longitude?: number;
}

export class UpdateCartDto {
  @IsOptional() @IsString() @MaxLength(30) branch_code?: string;
  @IsOptional()
  @IsIn(CUSTOMER_ORDER_TYPES)
  order_type?: (typeof CUSTOMER_ORDER_TYPES)[number];

  /* a saved address of the signed-in customer */
  @IsOptional() @IsUUID() address_id?: string;

  /* a one-off address (guest, or not saved); coordinates required */
  @IsOptional() @ValidateNested() @Type(() => AddressDto) address?: AddressDto;

  /* null = as soon as possible */
  @IsOptional() @IsDateString() scheduled_for?: string | null;

  @IsOptional() @IsString() @MaxLength(60) coupon_code?: string | null;
  @IsOptional() @IsString() @MaxLength(300) notes?: string | null;
}

export class CartModifierDto {
  @IsUUID() group_id!: string;
  @IsUUID() option_id!: string;
}

export class AddCartLineDto {
  /* a meal has combo_id instead of item_id */
  @ValidateIf((o: AddCartLineDto) => o.combo_id === undefined)
  @IsUUID()
  item_id!: string;

  /* E8: a meal (combo v2); quantity is then a whole number of meals */
  @IsOptional()
  @IsUUID()
  combo_id?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => MealSelectionDto)
  combo?: MealSelectionDto;

  @IsNumber({ maxDecimalPlaces: 3 }) @Min(0.001) @Max(999) quantity!: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => CartModifierDto)
  modifiers?: CartModifierDto[];

  /* E3: a "build your order" line */
  @IsOptional()
  @ValidateNested()
  @Type(() => BuilderSelectionDto)
  builder?: BuilderSelectionDto;

  @IsOptional() @IsString() @MaxLength(300) notes?: string;
}

export class UpdateCartLineDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(999)
  quantity?: number;
  @IsOptional() @IsString() @MaxLength(300) notes?: string | null;
}

/* ---------------- checkout ---------------- */

export class GuestContactDto {
  @IsString() @MinLength(2) @MaxLength(150) name!: string;
  @IsString() @MinLength(7) @MaxLength(20) phone!: string;
}

export class CheckoutDto {
  @IsIn(['cod', 'online'])
  payment_method!: 'cod' | 'online';

  /* required for online: the gateway token (never a card number) */
  @IsOptional() @IsString() @MaxLength(200) payment_token?: string;

  /* N1_PAY: online without a token - create the order as pending_payment, then POST direct/orders/:id/online-payment and confirm with the provider SDK (3-D Secure) */
  @IsOptional() @IsBoolean() provider_sdk?: boolean;

  /* required: a retry with the same key returns the same order */
  @IsString() @MinLength(8) @MaxLength(64) idempotency_key!: string;

  /* the total the customer saw; a different server total is refused with DRC_PRICE_CHANGED */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  expected_total?: number;

  /* a guest must give name and phone */
  @IsOptional()
  @ValidateNested()
  @Type(() => GuestContactDto)
  guest?: GuestContactDto;

  @IsOptional() @IsBoolean() allergen_ack?: boolean;
  @IsOptional() @IsString() @MaxLength(300) notes?: string;
}

export class ListQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

export class BranchCodeQueryDto {
  @IsOptional() @IsString() @MaxLength(30) branch_code?: string;
}

export class UpdateProfileDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(150) name?: string;
  @IsOptional() @IsEmail() @MaxLength(150) email?: string;
  @IsOptional() @IsDateString() dob?: string;
  @IsOptional() @IsIn(['male', 'female', 'other']) gender?: string;
}

/* ---------------- coverage ---------------- */

export class CoverageQueryDto {
  @Type(() => Number) @IsNumber() @Min(-90) @Max(90) latitude!: number;
  @Type(() => Number) @IsNumber() @Min(-180) @Max(180) longitude!: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) order_amount?: number;
  @IsOptional() @IsString() @MaxLength(30) branch_code?: string;
}

/* ---------------- reservations ---------------- */

export class AvailabilityQueryDto {
  @IsString() @MaxLength(30) branch_code!: string;

  @Matches(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
  date!: string;

  @Type(() => Number) @IsInt() @Min(1) @Max(200) party_size!: number;
}

export class CreateReservationDto {
  @IsString() @MaxLength(30) branch_code!: string;

  /* an instant (ISO with offset) that is one of the slots returned by availability */
  @IsDateString() starts_at!: string;

  @IsInt() @Min(1) @Max(200) party_size!: number;

  /* a guest gives name and phone; a signed-in customer may omit them */
  @IsOptional() @IsString() @MinLength(2) @MaxLength(150) name?: string;
  @IsOptional() @IsString() @MinLength(7) @MaxLength(20) phone?: string;
  @IsOptional() @IsString() @MaxLength(300) notes?: string;
}

export class CancelReservationDto {
  /* a guest proves the booking with the phone it was made with */
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @IsString() @MaxLength(200) reason?: string;
}
