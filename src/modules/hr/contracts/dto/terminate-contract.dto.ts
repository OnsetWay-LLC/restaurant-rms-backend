import { IsDateString, IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class TerminateContractDto {
  @IsDateString({ strict: true })
  termination_date!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
