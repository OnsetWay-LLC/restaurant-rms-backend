import { Transform } from 'class-transformer';

import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

import { ACCOUNT_TYPES } from '../../accounting.constants';
import type { AccountType } from '../../accounting.constants';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

export class ListAccountsQueryDto {
  /*
   * true → nested tree; default → flat list ordered by code.
   */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  tree?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @IsOptional()
  @IsIn(ACCOUNT_TYPES)
  account_type?: AccountType;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  is_active?: boolean;

  /*
   * true → leaf accounts only (for journal entry line pickers).
   */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  is_postable?: boolean;
}
