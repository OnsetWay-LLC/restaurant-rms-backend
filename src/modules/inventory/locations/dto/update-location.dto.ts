import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

/*
 * PATCH /inventory/locations/:id
 */
export class UpdateLocationDto {
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9._-]{1,30}$/, {
    message: 'code may contain letters, digits, ".", "_" and "-" (max 30)',
  })
  code?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name?: string;

  /*
   * A shelf with stock cannot be deactivated.
   */
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}
