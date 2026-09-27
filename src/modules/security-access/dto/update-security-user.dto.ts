import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

import type { SecurityUserStatus } from '../security-access.types';

/*
 * FR-SEC-001 — PATCH /security/users/:id
 *
 * SRS body: status, full_name, default_branch_id.
 * default_branch_id may be sent as null to clear it
 * (@IsOptional skips validation for null).
 */
export class UpdateSecurityUserDto {
  @IsOptional()
  @IsIn(['active', 'suspended', 'terminated'])
  status?: SecurityUserStatus;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  full_name?: string;

  @IsOptional()
  @IsUUID()
  default_branch_id?: string | null;
}
