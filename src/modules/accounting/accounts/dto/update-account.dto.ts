import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

/*
 * PATCH /accounting/accounts/:id — rename or (de)activate.
 * code / type / parent are not editable (FR-ACC-001).
 */
export class UpdateAccountDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}
