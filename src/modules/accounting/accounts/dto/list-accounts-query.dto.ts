import { Transform, Type } from 'class-transformer';

import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { ACCOUNT_TYPES } from '../../accounting.constants';
import type { AccountType } from '../../accounting.constants';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

export class ListAccountsQueryDto {
  /*
   * The book (branch). Empty → every book the user may see: a flat list,
   * or with tree=true the group view (one tree per book).
   */
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  /*
   * true → nested tree; default → flat list ordered by code.
   */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  tree?: boolean;

  /*
   * tree=true: the closing balance of every node up to today.
   */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  with_balances?: boolean;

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
   * true → level-4 accounts only (for journal entry line pickers).
   */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  is_postable?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(4)
  level?: number;
}
