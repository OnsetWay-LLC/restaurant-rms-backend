import { Transform, Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';

const upper = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;

/* PUT /document-numbering/settings/:docType - send only what changes */
export class UpdateNumberingDto {
  /* 1 to 6 capital English letters or digits */
  @IsOptional()
  @Transform(upper)
  @IsString()
  @Matches(/^[A-Z0-9]{1,6}$/, {
    message: 'prefix must be 1 to 6 capital English letters or digits',
  })
  prefix?: string;

  /* how many digits the running number is padded to (3 to 10) */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(3)
  @Max(10)
  digits?: number;

  /* the number the next document of the current year will get */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2000000000)
  next_number?: number;
}

export class NumberingQueryDto {
  /* the year whose last number is shown (default: this year) */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2200)
  year?: number;
}
