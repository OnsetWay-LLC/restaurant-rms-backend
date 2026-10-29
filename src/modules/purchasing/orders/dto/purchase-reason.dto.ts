import { IsString, MaxLength, MinLength } from 'class-validator';

/*
 * Cancel / close of a purchasing document: the reason is mandatory.
 */
export class PurchaseReasonDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}
