import {
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * One line: either debit or credit (> 0), checked by the service
 * (422 INVALID_JOURNAL_LINE).
 */
export class JournalLineDto {
  @IsUUID()
  account_id!: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  debit?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  credit?: number;

  /*
   * Optional branch dimension (branch reports at the parent).
   */
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}
