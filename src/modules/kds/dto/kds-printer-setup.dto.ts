import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsUUID,
} from 'class-validator';

export class PutLayoutDto {
  /* the layout object, or null = back to the default (checked by the service: 422) */
  @IsOptional()
  layout?: unknown;
}

export class TestReceiptDto {
  @IsOptional()
  layout?: unknown;
}

export class PutAssignmentsDto {
  @IsOptional()
  @IsIn(['all', 'selected'])
  kiosk_scope?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsUUID('all', { each: true })
  kiosk_device_ids?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsUUID('all', { each: true })
  terminal_ids?: string[];
}

export class DeviceSettingsQueryDto {
  @IsUUID()
  branch_id!: string;
}

export class PutDeviceSettingsDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsBoolean()
  allow_add_from_kds?: boolean;

  @IsOptional()
  @IsBoolean()
  allow_add_from_pos?: boolean;
}
