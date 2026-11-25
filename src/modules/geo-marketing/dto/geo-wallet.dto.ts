import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/* ?wait=true: answer after the Google calls finished (otherwise they run in the background) */
const toBool = ({ value }: { value: unknown }): unknown =>
  value === 'true' || value === '1' || value === true
    ? true
    : value === 'false' || value === '0' || value === false
      ? false
      : value;

export class WaitQueryDto {
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  wait?: boolean;
}

export class LiveQueryDto {
  /* also call Google (token + issuer access): needs network and a few seconds */
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  live?: boolean;
}

export class ListPassesQueryDto {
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
  @IsIn(['apple', 'google'])
  platform?: 'apple' | 'google';

  @IsOptional()
  @IsIn(['active', 'voided'])
  status?: 'active' | 'voided';

  @IsOptional()
  @IsUUID()
  offer_id?: string;
}

export class VoidPassesDto {
  @IsOptional()
  @IsUUID()
  offer_id?: string;

  @IsOptional()
  @IsUUID()
  subscriber_id?: string;

  @IsOptional()
  @IsIn(['apple', 'google'])
  platform?: 'apple' | 'google';
}

/* ------------------------------ SMS / WhatsApp settings ------------------------------ */

export class UpsertMessagingDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  display_name?: string;

  /* the From number (Twilio) in E.164; empty string clears it */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  sender_id?: string;

  /*
   * Only the keys you send change. A value that is empty or looks like the masked
   * value returned by GET (contains "...") keeps the stored secret.
   */
  @IsOptional()
  @IsObject()
  credentials?: Record<string, string>;

  @IsOptional()
  @IsObject()
  config?: Record<string, unknown>;

  /* make this the active provider of its channel (needs a complete configuration) */
  @IsOptional()
  @IsBoolean()
  activate?: boolean;
}

export class MessagingTestDto {
  @Transform(trim)
  @IsString()
  @MinLength(7)
  @MaxLength(30)
  to!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  text?: string;
}

export class ListTestSendsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/* ------------------------------ Apple PassKit web service ------------------------------ */

export class PassRegisterDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  pushToken?: string;
}

export class PassLogDto {
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(2000, { each: true })
  logs!: string[];
}
