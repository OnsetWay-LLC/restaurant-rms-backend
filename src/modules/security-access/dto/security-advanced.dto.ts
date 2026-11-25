import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

export class CreateFieldPermissionDto {
  @IsString()
  @MaxLength(60)
  resource!: string;

  /* JSON key in the response / body, e.g. salary, national_id */
  @IsString()
  @Matches(/^[a-z][a-z0-9_]{0,79}$/i, {
    message: 'field_name must be a JSON key',
  })
  field_name!: string;

  @IsUUID()
  role_id!: string;

  @IsIn(['hidden', 'masked', 'read_only'])
  access!: 'hidden' | 'masked' | 'read_only';

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class UpdateFieldPermissionDto {
  @IsOptional()
  @IsIn(['hidden', 'masked', 'read_only'])
  access?: 'hidden' | 'masked' | 'read_only';

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class ListFieldPermissionsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  resource?: string;

  @IsOptional()
  @IsUUID()
  role_id?: string;
}

export class CreateSodRuleDto {
  @IsString()
  @Matches(/^[A-Z][A-Z0-9_]{2,59}$/, {
    message: 'code must be UPPER_SNAKE_CASE',
  })
  code!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(150)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsIn(['permission_pair', 'same_document'])
  rule_type!: 'permission_pair' | 'same_document';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  permission_a?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  permission_b?: string;

  /* 'METHOD /route/:id', e.g. POST /accounting/journal-entries */
  @IsOptional()
  @IsString()
  @Matches(/^(POST|PUT|PATCH|DELETE) \/[A-Za-z0-9\-_/:]+$/, {
    message: "action_a must look like 'POST /accounting/journal-entries'",
  })
  action_a?: string;

  @IsOptional()
  @IsString()
  @Matches(/^(POST|PUT|PATCH|DELETE) \/[A-Za-z0-9\-_/:]+$/, {
    message:
      "action_b must look like 'POST /accounting/journal-entries/:id/actions/approve'",
  })
  action_b?: string;

  @IsOptional()
  @IsIn(['block', 'warn'])
  mode?: 'block' | 'warn';

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  is_active?: boolean;
}

export class UpdateSodRuleDto {
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  permission_a?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  permission_b?: string;

  @IsOptional()
  @IsString()
  @Matches(/^(POST|PUT|PATCH|DELETE) \/[A-Za-z0-9\-_/:]+$/)
  action_a?: string;

  @IsOptional()
  @IsString()
  @Matches(/^(POST|PUT|PATCH|DELETE) \/[A-Za-z0-9\-_/:]+$/)
  action_b?: string;

  @IsOptional()
  @IsIn(['block', 'warn'])
  mode?: 'block' | 'warn';

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  is_active?: boolean;
}

export class SodViolationsQueryDto {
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
  @IsString()
  @MaxLength(60)
  rule_code?: string;

  @IsOptional()
  @IsIn(['blocked', 'warned'])
  outcome?: 'blocked' | 'warned';

  @IsOptional()
  @IsUUID()
  actor_user_id?: string;
}

export class RoleMatrixQueryDto {
  @IsOptional()
  @IsIn(['json', 'csv', 'xlsx'])
  format?: 'json' | 'csv' | 'xlsx';
}
