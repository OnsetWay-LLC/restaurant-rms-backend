import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

import { BuilderSelectionDto } from '../../../menu/dto/builder.dto';
import { MealSelectionDto } from '../../../menu/dto/meal.dto';
import { REQUEST_TYPES, SERVICE_SUBTYPES } from '../qr.constants';

/* the browser makes up a device id once (e.g. a random UUID kept in localStorage) */
const DEVICE_ID = /^[A-Za-z0-9_-]{8,64}$/;

export class CreateServiceRequestDto {
  @IsIn(REQUEST_TYPES)
  type!: (typeof REQUEST_TYPES)[number];

  /* only for need_service */
  @IsOptional()
  @IsIn(SERVICE_SUBTYPES)
  sub_type?: (typeof SERVICE_SUBTYPES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;

  @IsOptional()
  @Matches(DEVICE_ID)
  device_id?: string;
}

export class QrModifierDto {
  @IsUUID()
  group_id!: string;

  @IsUUID()
  option_id!: string;
}

export class AddDraftItemDto {
  @Matches(DEVICE_ID)
  device_id!: string;

  /* a meal has combo_id instead of item_id */
  @ValidateIf((o: AddDraftItemDto) => o.combo_id === undefined)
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

  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(99)
  quantity!: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => QrModifierDto)
  modifiers?: QrModifierDto[];

  /* E3: a "build your order" item */
  @IsOptional()
  @ValidateNested()
  @Type(() => BuilderSelectionDto)
  builder?: BuilderSelectionDto;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

export class UpdateDraftItemDto {
  @Matches(DEVICE_ID)
  device_id!: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(99)
  quantity?: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

export class DeviceQueryDto {
  @Matches(DEVICE_ID)
  device_id!: string;
}

export class DraftContactDto {
  @Matches(DEVICE_ID)
  device_id!: string;

  @IsString()
  @MinLength(6)
  @MaxLength(20)
  phone!: string;
}

export class SubmitDraftDto {
  @Matches(DEVICE_ID)
  device_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class TrackerNotifyDto {
  @IsIn(['sms', 'whatsapp'])
  channel!: 'sms' | 'whatsapp';

  @IsString()
  @MinLength(6)
  @MaxLength(20)
  phone!: string;
}

export class PushKeysDto {
  @IsString()
  @MaxLength(200)
  p256dh!: string;

  @IsString()
  @MaxLength(100)
  auth!: string;
}

export class TrackerPushDto {
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(500)
  endpoint!: string;

  @ValidateNested()
  @Type(() => PushKeysDto)
  keys!: PushKeysDto;
}

export class BoardQueryDto {
  @IsUUID()
  branch!: string;
}
