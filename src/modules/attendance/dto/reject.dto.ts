import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/*
 * BR-ATT-20 — a rejection needs a written reason.
 */
export class RejectDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
