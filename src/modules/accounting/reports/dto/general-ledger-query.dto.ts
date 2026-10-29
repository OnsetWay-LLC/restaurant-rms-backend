import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsUUID,
  Matches,
  Max,
  Min,
} from 'class-validator';

import { CLOSING_MODES } from './closing-mode';
import type { ClosingMode } from './closing-mode';

/*
 * FR-ACC-011 — GET /accounting/general-ledger/:accountId
 */
export class GeneralLedgerQueryDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  /* after_closing (default): the closing entry counts; before_closing: left out */
  @IsOptional()
  @IsIn(CLOSING_MODES)
  closing_mode?: ClosingMode;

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
}
