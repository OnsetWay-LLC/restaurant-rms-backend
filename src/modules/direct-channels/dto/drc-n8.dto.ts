import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { CUSTOMER_CHANNELS } from '../drc.constants';
import type { CustomerChannel } from '../drc.constants';
import { SOCIAL_PROVIDERS } from '../providers/drc-n8-providers';
import type { SocialProviderCode } from '../providers/drc-n8-providers';

export class ComboSelectionDto {
  @IsUUID() slot_id!: string;
  @IsUUID() item_id!: string;
}

export class AddCartComboDto {
  @IsUUID() combo_id!: string;

  @IsNumber({ maxDecimalPlaces: 0 }) @Min(1) @Max(99) quantity!: number;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => ComboSelectionDto)
  selections!: ComboSelectionDto[];

  @IsOptional() @IsString() @MaxLength(300) notes?: string;
}

export class UpdateCartComboDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 0 })
  @Min(1)
  @Max(99)
  quantity?: number;
  @IsOptional() @IsString() @MaxLength(300) notes?: string | null;
}

export class RegisterDeviceDto {
  @IsIn(['ios', 'android', 'web'])
  platform!: 'ios' | 'android' | 'web';

  @IsString() @MinLength(10) @MaxLength(512) token!: string;

  @IsOptional() @IsString() @MaxLength(40) app_version?: string;
}

export class SocialLoginDto {
  @IsIn(SOCIAL_PROVIDERS)
  provider!: SocialProviderCode;

  @IsString() @MinLength(10) @MaxLength(4096) id_token!: string;

  @IsOptional() @IsIn(CUSTOMER_CHANNELS) channel?: CustomerChannel;

  @IsOptional() @IsString() @MaxLength(100) device_id?: string;
}

export class SocialLinkDto {
  @IsIn(SOCIAL_PROVIDERS)
  provider!: SocialProviderCode;

  @IsString() @MinLength(10) @MaxLength(4096) id_token!: string;
}

export class CodCollectedDto {
  /* the terminal whose open cash session receives the cash; default = the branch online terminal */
  @IsOptional() @IsUUID() terminal_id?: string;
}

export class SendPushDto {
  @IsUUID() customer_id!: string;
  @IsString() @MinLength(2) @MaxLength(100) title!: string;
  @IsString() @MinLength(2) @MaxLength(300) body!: string;
}

export class SettlementsQueryDto {
  @IsOptional() @IsIn(['posted', 'failed']) status?: 'posted' | 'failed';
}

export class RemoveDeviceDto {
  @IsString() @MinLength(10) @MaxLength(512) token!: string;
}
