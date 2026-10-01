import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class ReopenPeriodDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
