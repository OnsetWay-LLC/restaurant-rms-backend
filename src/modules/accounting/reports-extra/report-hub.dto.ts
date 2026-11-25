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
} from 'class-validator';

import { OUTPUT_FORMATS } from '../../reports-registry/output/output.types';
import type { OutputFormat } from '../../reports-registry/output/output.types';
import {
  JOURNAL_ENTRY_STATUSES,
  JOURNAL_ENTRY_TYPES,
} from '../journal-entries/journal-entries.types';
import type {
  JournalEntryStatus,
  JournalEntryType,
} from '../journal-entries/journal-entries.types';
import { CLOSING_MODES } from '../reports/dto/closing-mode';
import type { ClosingMode } from '../reports/dto/closing-mode';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

/*
 * One query shape for every report of the accounting / tax hub (the
 * required fields differ per report and are checked in the service with
 * a 422 and a code). Export-only fields are ignored by the JSON routes.
 */
export class HubQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Matches(DATE, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(DATE, { message: 'to must be YYYY-MM-DD' })
  to?: string;

  @IsOptional()
  @Matches(DATE, { message: 'as_of must be YYYY-MM-DD' })
  as_of?: string;

  /* trial balance by level: how deep the tree goes (1 to 4) */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(4)
  depth?: number;

  @IsOptional()
  @IsIn(CLOSING_MODES)
  closing_mode?: ClosingMode;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  hide_zero?: boolean;

  /* account statement */
  @IsOptional()
  @IsUUID()
  account_id?: string;

  /* declaration summary */
  @IsOptional()
  @Matches(/^[A-Z][A-Z0-9_]{1,39}$/, {
    message: 'form must be a tax return template code',
  })
  form?: string;

  /* journal export filters */
  @IsOptional()
  @IsIn([...JOURNAL_ENTRY_STATUSES])
  status?: JournalEntryStatus;

  @IsOptional()
  @IsIn([...JOURNAL_ENTRY_TYPES])
  entry_type?: JournalEntryType;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  /* export options */
  @IsOptional()
  @IsIn(OUTPUT_FORMATS)
  format?: OutputFormat;

  @IsOptional()
  @IsIn(['ar', 'en'])
  lang?: 'ar' | 'en';

  @IsOptional()
  @IsIn(['portrait', 'landscape'])
  orientation?: 'portrait' | 'landscape';

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  autoprint?: boolean;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  allow_html_fallback?: boolean;
}
