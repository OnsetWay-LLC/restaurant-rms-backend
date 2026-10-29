import { IsString, MaxLength, MinLength } from 'class-validator';

/* cancel / reverse / override-match */
export class InvoiceReasonDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}
