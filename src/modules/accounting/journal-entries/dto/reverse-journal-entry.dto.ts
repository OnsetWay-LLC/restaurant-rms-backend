import {
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

/*
 * FR-ACC-009 — reversal_date defaults to today (restaurant timezone).
 */
export class ReverseJournalEntryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(400)
  reason!: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'reversal_date must be YYYY-MM-DD',
  })
  reversal_date?: string;
}
