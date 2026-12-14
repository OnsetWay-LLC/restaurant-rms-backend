import {
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export const LIMIT_RESOURCES = ['users', 'branches', 'warehouses'] as const;

export class CreateLimitRequestDto {
  @IsIn(LIMIT_RESOURCES)
  resource!: (typeof LIMIT_RESOURCES)[number];

  @IsIn(['increase', 'decrease'])
  direction!: 'increase' | 'decrease';

  @IsInt()
  @Min(1)
  @Max(500)
  quantity!: number;

  /* decrease only: the ids to keep active (see GET keep-candidates) */
  @IsOptional()
  @IsObject()
  keep?: Record<string, string[]>;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class ActOnLimitRequestDto {
  @IsOptional()
  @IsIn(['cash', 'bank_transfer', 'cliq'])
  payment_method?: 'cash' | 'bank_transfer' | 'cliq';

  @IsOptional()
  @IsString()
  @MaxLength(190)
  transaction_reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class PortalSessionDto {
  @IsIn(['renewal', 'plan_change', 'billing'])
  purpose!: 'renewal' | 'plan_change' | 'billing';

  @IsOptional()
  @IsUrl({ require_tld: false })
  @MaxLength(500)
  return_url?: string;
}
