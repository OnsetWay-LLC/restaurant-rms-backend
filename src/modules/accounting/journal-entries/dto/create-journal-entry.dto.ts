import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { JournalLineDto } from './journal-line.dto';

/*
 * FR-ACC-007 — POST /accounting/journal-entries (saved as draft).
 * Fewer than 2 lines → 422 JOURNAL_ENTRY_REQUIRES_MIN_TWO_LINES.
 */
export class CreateJournalEntryDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'entry_date must be YYYY-MM-DD' })
  entry_date!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  /*
   * The opening-balances entry of a book (when the restaurant starts
   * using the system): balance-sheet accounts only, one per book.
   */
  @IsOptional()
  @IsBoolean()
  is_opening?: boolean;

  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => JournalLineDto)
  lines!: JournalLineDto[];
}
