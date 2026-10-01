import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

import { ACCOUNT_TYPES } from '../../accounting.constants';
import type { AccountType } from '../../accounting.constants';

/*
 * FR-ACC-001 / 002 — POST /accounting/accounts
 * The type and normal balance come from the parent account.
 * code is optional: without it the next code under the parent is used.
 */
export class CreateAccountDto {
  @IsUUID()
  parent_account_id!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name!: string;

  @IsOptional()
  @Matches(/^[0-9]{1,20}$/, { message: 'code must contain digits only' })
  code?: string;

  /*
   * Optional check: must equal the parent type when sent.
   */
  @IsOptional()
  @IsIn(ACCOUNT_TYPES)
  account_type?: AccountType;
}
