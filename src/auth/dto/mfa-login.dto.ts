import { IsString, Length } from 'class-validator';

export class MfaLoginDto {
  @IsString()
  challenge!: string;

  @IsString()
  @Length(6, 6)
  code!: string;
}
