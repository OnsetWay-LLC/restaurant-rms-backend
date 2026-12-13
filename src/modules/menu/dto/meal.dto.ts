import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export class MealModifierDto {
  @IsUUID()
  group_id!: string;

  @IsUUID()
  option_id!: string;
}

export class MealUnitDto {
  @IsString()
  @Matches(/^[A-Za-z0-9._-]{1,60}$/)
  choice_id!: string;

  @IsInt()
  @Min(1)
  @Max(99)
  quantity!: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => MealModifierDto)
  modifiers?: MealModifierDto[];
}

export class MealSlotPicksDto {
  @IsUUID()
  slot_id!: string;

  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => MealUnitDto)
  units!: MealUnitDto[];
}

/* E8: the body of a meal line ({ combo_id, quantity, combo: { slots } }) - the combo part */
export class MealSelectionDto {
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => MealSlotPicksDto)
  slots!: MealSlotPicksDto[];
}
