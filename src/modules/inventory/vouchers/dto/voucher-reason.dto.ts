import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class VoucherReasonDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
