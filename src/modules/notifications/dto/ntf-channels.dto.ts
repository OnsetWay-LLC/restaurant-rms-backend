import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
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

export const NTF_CHANNELS = ['email', 'fcm', 'apns'] as const;
export type NtfChannelCode = (typeof NTF_CHANNELS)[number];

/* PUT /notifications/channels/:channel (ntf.settings.configure) */
export class UpdateChannelDto {
  @IsOptional()
  @IsBoolean()
  is_enabled?: boolean;

  /*
   * fcm : { project_id }                       (optional when the service account JSON has it)
   * apns: { team_id, key_id, bundle_id, environment: "production" | "sandbox" }
   * email: none (SMTP lives in the server environment)
   */
  @IsOptional()
  @IsObject()
  config?: Record<string, unknown>;

  /*
   * fcm : the service account JSON (text)       apns: the .p8 private key (PEM text)
   * Stored encrypted, never returned. Send it again only to replace it.
   */
  @IsOptional()
  @IsString()
  @MinLength(20)
  @MaxLength(20000)
  secret?: string;
}

/* POST /notifications/channels/:channel/test */
export class TestChannelDto {
  /* fcm / apns: a device token to try. Without it only the credentials are checked. */
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  token?: string;

  @IsOptional()
  @IsIn(['android', 'ios', 'web'])
  platform?: 'android' | 'ios' | 'web';

  /* email: the address to send the test to (default: the e-mail of the caller) */
  @IsOptional()
  @IsEmail()
  to?: string;

  /* fcm only: true (default) = FCM validate_only, nothing reaches the device */
  @IsOptional()
  @IsBoolean()
  dry_run?: boolean;
}

/* POST /notifications/devices */
export class RegisterDeviceDto {
  @IsIn(['android', 'ios', 'web'])
  platform!: 'android' | 'ios' | 'web';

  @IsString()
  @MinLength(10)
  @MaxLength(4096)
  token!: string;

  /* default: ios -> apns, android / web -> fcm */
  @IsOptional()
  @IsIn(['fcm', 'apns'])
  provider?: 'fcm' | 'apns';

  /* APNs topic (bundle id) of the app that owns the token */
  @IsOptional()
  @IsString()
  @MaxLength(150)
  app_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  device_label?: string;
}

/* GET /notifications/deliveries */
export class ListDeliveriesQueryDto {
  @IsOptional()
  @IsIn(['pending', 'sent', 'failed', 'skipped', 'dead'])
  status?: 'pending' | 'sent' | 'failed' | 'skipped' | 'dead';

  @IsOptional()
  @IsIn(['email', 'push'])
  channel?: 'email' | 'push';

  @IsOptional()
  @IsUUID()
  user_id?: string;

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
}
