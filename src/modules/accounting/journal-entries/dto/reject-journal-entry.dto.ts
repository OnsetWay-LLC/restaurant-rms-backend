import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class RejectJournalEntryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
