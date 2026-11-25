import {
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

export const PREFERENCE_TYPES = [
  'dietary',
  'allergy',
  'favorite_item',
] as const;
export const ALLERGY_SEVERITIES = [
  'mild',
  'moderate',
  'severe',
  'life_threatening',
] as const;

export class CreatePreferenceDto {
  @IsIn(PREFERENCE_TYPES)
  preference_type!: (typeof PREFERENCE_TYPES)[number];

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  value!: string;

  /* mandatory when preference_type = allergy (BR-CRM-06) */
  @IsOptional()
  @IsIn(ALLERGY_SEVERITIES)
  severity?: (typeof ALLERGY_SEVERITIES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

/* X1_REMAINING: edit a preference (the type cannot change; delete + add for that) */
export class UpdatePreferenceDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  value?: string;

  /* an allergy keeps a severity (BR-CRM-06); other types ignore it */
  @IsOptional()
  @IsIn(ALLERGY_SEVERITIES)
  severity?: (typeof ALLERGY_SEVERITIES)[number];

  /* send an empty string to clear the note */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
