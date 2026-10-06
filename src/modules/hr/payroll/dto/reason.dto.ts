import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class PayrollReasonDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
