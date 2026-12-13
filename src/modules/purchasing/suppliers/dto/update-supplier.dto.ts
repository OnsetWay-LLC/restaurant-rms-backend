import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { SUPPLIER_STATUSES } from '../suppliers.types';
import type { SupplierStatus } from '../suppliers.types';

/*
 * PATCH /purchasing/suppliers/:id
 * Optional text fields accept null to clear them.
 */
export class UpdateSupplierDto {
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  tax_registration_no?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string | null;

  @IsOptional()
  @IsEmail()
  @MaxLength(150)
  email?: string | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  payment_terms_days?: number;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  category?: string | null;

  /*
   * BR-PUR-11 — blacklisted suppliers cannot be used on receipts.
   */
  @IsOptional()
  @IsIn([...SUPPLIER_STATUSES])
  status?: SupplierStatus;

  /*
   * Required when status = blacklisted.
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  blacklist_reason?: string;
}
