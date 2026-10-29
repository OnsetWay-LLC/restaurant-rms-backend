import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

import {
  FINANCIAL_STATEMENTS,
  NORMAL_BALANCES,
} from '../../accounting.constants';
import type {
  FinancialStatement,
  NormalBalance,
} from '../../accounting.constants';
import type { AccountNames } from '../../chart-names.i18n';

import { IsAccountNames } from './account-names.validator';

/*
 * POST /accounting/accounts — a level-4 account under a level-3
 * category of the same book. The number is always the next free one;
 * the type and nature come from the category.
 * Type 9 («أخرى»): normal_balance and statement are required.
 */
export class CreateAccountDto {
  @IsUUID()
  parent_account_id!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name!: string;

  /* translations: { ar, en, zh, de, es, pt, it, fr, tr } (all optional) */
  @IsOptional()
  @IsAccountNames()
  names?: AccountNames;

  @IsOptional()
  @IsIn(NORMAL_BALANCES)
  normal_balance?: NormalBalance;

  @IsOptional()
  @IsIn(FINANCIAL_STATEMENTS)
  statement?: FinancialStatement;
}
