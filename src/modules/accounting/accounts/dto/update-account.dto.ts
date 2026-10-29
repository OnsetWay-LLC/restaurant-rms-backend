import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  IsIn,
  ValidateIf,
} from 'class-validator';

import type { AccountNames } from '../../chart-names.i18n';

import { IsAccountNames } from './account-names.validator';

/*
 * PATCH /accounting/accounts/:id
 * - name: semi / scratch charts (not in auto, not a copied account).
 * - is_active: the CFO only (acc.chart-of-accounts.deactivate).
 * - mother_account_code: scratch branch account → the mother account
 *   it is consolidated into (null clears it).
 */
export class UpdateAccountDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name?: string;

  /* translations: replaces the stored ones (same rules as `name`) */
  @IsOptional()
  @IsAccountNames()
  names?: AccountNames;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @Matches(/^[0-9]{1,20}$/, { message: 'mother_account_code: digits only' })
  mother_account_code?: string | null;

  /*
   * Where the account's movement is shown in the cash-flow statement
   * (null clears it: the report's built-in rule applies again).
   */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsIn(['cash', 'operating', 'investing', 'financing'])
  cash_flow_class?: 'cash' | 'operating' | 'investing' | 'financing' | null;
}
