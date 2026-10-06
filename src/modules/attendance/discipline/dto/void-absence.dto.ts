import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class VoidAbsenceDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
