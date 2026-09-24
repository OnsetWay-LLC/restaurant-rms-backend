import { IsNotEmpty, IsNumber, IsString, MaxLength } from 'class-validator';

import { Type } from 'class-transformer';

export class ReviseItemUnitFactorDto {
  @Type(() => Number)
  @IsNumber({
    allowNaN: false,
    allowInfinity: false,
  })
  new_factor!: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
