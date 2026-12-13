import { Type } from 'class-transformer';
import {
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

export class CreateTerminalDto {
  @IsUUID()
  branch_id!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name!: string;

  /* optional; the system numbers the terminals of the branch (T-01, T-02…) */
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,30}$/)
  terminal_code?: string;

  /* Q1: 'kiosk' = a self-order kiosk screen (it identifies itself with X-Device-Token, no PIN sign-in); default 'pos' */
  @IsOptional()
  @IsIn(['pos', 'kiosk'])
  kind?: 'pos' | 'kiosk';
}

export class RevokeTerminalDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class ListTerminalsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['active', 'revoked'])
  status?: 'active' | 'revoked';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/* C16 */
export class RenameTerminalDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name!: string;
}

/* C20 */
export class PairingCodeDto {
  @IsOptional()
  @IsString()
  @Matches(/^[a-z]{2}(-[A-Za-z]{2})?$/)
  locale?: string;
}

export class PairDto {
  @IsString()
  @Matches(/^[0-9 ]{6,12}$/)
  code!: string;
}
