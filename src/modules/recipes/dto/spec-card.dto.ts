import {
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class SpecCardQueryDto {
  /* default: the current approved version (else the open draft) */
  @IsOptional()
  @IsUUID()
  version_id?: string;
}

/*
 * RCP B-4b — PUT /recipes/:id/spec-card. Every field optional; null
 * clears it.
 */
export class UpdateSpecCardDto {
  /*
   * 3.6 — { "ar": "...", "en": "..." } in the menu languages (null or
   * "" removes a language). The _ar / _en fields below still work.
   */
  @IsOptional()
  @IsObject()
  plating_instructions?: Record<string, string | null>;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  plating_instructions_ar?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  plating_instructions_en?: string | null;

  /* A3: { "ar": "...", "en": null } - only the languages that changed; null or "" clears one */
  @IsOptional()
  @IsObject()
  preparation_steps?: Record<string, string | null>;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  serving_vessel?: string | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  prep_time_minutes?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  cook_time_minutes?: number | null;
}
