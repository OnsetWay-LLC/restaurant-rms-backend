import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

export const EVENT_KEY_RE = /^[a-z][a-z0-9_.-]{2,79}$/;

export class RuleLineDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  mapping_key?: string;

  @IsOptional()
  @IsUUID()
  account_id?: string;

  @Matches(/^\d{1,4}(\.\d{1,4})?$/, { message: 'weight_pct must be a decimal' })
  weight_pct!: string;

  @IsOptional()
  @Matches(/^[a-z][a-z0-9_]{0,39}$/, {
    message: 'amount_field must be snake_case',
  })
  amount_field?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;
}

export class CreatePostingRuleDto {
  /* null / missing = all books (mapping_key lines only) */
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @Matches(EVENT_KEY_RE, {
    message: 'event_key must be lower-case, e.g. pos.payment.card',
  })
  event_key!: string;

  @IsString()
  @MaxLength(200)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsOptional()
  @IsObject()
  condition_json?: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  composite_fields?: Record<string, string[]>;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => RuleLineDto)
  debit_lines!: RuleLineDto[];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => RuleLineDto)
  credit_lines!: RuleLineDto[];

  /* activate right after saving (validated the same way) */
  @IsOptional()
  @IsBoolean()
  activate?: boolean;
}

export class UpdatePostingRuleDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsOptional()
  @IsObject()
  condition_json?: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  composite_fields?: Record<string, string[]>;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => RuleLineDto)
  debit_lines?: RuleLineDto[];

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => RuleLineDto)
  credit_lines?: RuleLineDto[];
}

export class ListPostingRulesQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  event_key?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  active?: string;
}

export class PreviewPostingRuleDto {
  /* test a saved rule ... */
  @IsOptional()
  @IsUUID()
  rule_id?: string;

  /* ... or find the rule that would apply to an event */
  @IsOptional()
  @Matches(EVENT_KEY_RE)
  event_key?: string;

  @IsUUID()
  book_branch_id!: string;

  @IsObject()
  amounts!: Record<string, string>;

  @IsOptional()
  @IsObject()
  context?: Record<string, string | number | boolean | null>;
}
