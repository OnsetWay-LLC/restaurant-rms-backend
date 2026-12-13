import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/* E3: the picks of a "build your order" line (not modifiers: ids are the library keys) */
export class BuilderPickDto {
  @IsString()
  @MaxLength(100)
  group_id!: string;

  @IsString()
  @MaxLength(100)
  option_id!: string;
}

export class BuilderSelectionDto {
  @IsString()
  @MaxLength(40)
  kind!: string;

  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => BuilderPickDto)
  picks!: BuilderPickDto[];
}
