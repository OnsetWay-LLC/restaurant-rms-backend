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
} from 'class-validator';

import {
  JOURNAL_ENTRY_STATUSES,
  JOURNAL_ENTRY_TYPES,
} from '../journal-entries.types';
import type {
  JournalEntryStatus,
  JournalEntryType,
} from '../journal-entries.types';

export class ListJournalEntriesQueryDto {
  /* ACC-ENT: one book (branch); empty = every book the user may see */
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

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

  @IsOptional()
  @IsIn([...JOURNAL_ENTRY_STATUSES])
  status?: JournalEntryStatus;

  @IsOptional()
  @IsIn([...JOURNAL_ENTRY_TYPES])
  entry_type?: JournalEntryType;

  @IsOptional()
  @IsUUID()
  account_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  /* ACC-FX: entries with a line in another currency / with an old rate */
  @IsOptional()
  @IsIn(['true', 'false'])
  has_fx?: 'true' | 'false';

  @IsOptional()
  @IsIn(['true', 'false'])
  fx_stale?: 'true' | 'false';

  /*
   * Range on entry_date (YYYY-MM-DD).
   */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;

  /*
   * entry_number or description.
   */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}
