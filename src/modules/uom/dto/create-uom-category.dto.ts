import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class CreateUomCategoryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(30)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  @IsString()
  @IsNotEmpty()
  dimension!: string;
}
