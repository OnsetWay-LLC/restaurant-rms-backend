import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/*
 * reject / cancel / recall / reverse — reason is mandatory.
 */
export class TransferReasonDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
