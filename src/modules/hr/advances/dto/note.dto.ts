import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class AdvanceNoteDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class AdvanceReasonDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
