import {
  IsEmail,
  IsNotEmpty,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export class UpdateRestaurantDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  legal_name?: string | null;

  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  email?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  commercial_registration_number?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  tax_number?: string | null;

  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @Length(2, 2)
  country_code?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @Length(3, 3)
  currency_code?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  timezone?: string;
}
