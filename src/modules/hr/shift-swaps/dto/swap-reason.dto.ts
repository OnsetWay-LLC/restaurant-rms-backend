import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class SwapReasonDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
