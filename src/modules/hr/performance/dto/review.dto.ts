import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class ReviewScoreDto {
  @IsUUID()
  criterion_id!: string;

  @IsInt()
  @Min(1)
  @Max(5)
  score!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;
}

export class CreateReviewDto {
  @IsUUID()
  employee_id!: string;

  @IsDateString({ strict: true })
  period_from!: string;

  @IsDateString({ strict: true })
  period_to!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ReviewScoreDto)
  scores?: ReviewScoreDto[];

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  strengths?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  improvements?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  reviewer_comment?: string;
}

export class UpdateReviewDto {
  @IsOptional()
  @IsDateString({ strict: true })
  period_from?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  period_to?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ReviewScoreDto)
  scores?: ReviewScoreDto[];

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  strengths?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  improvements?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  reviewer_comment?: string;
}

export class AcknowledgeReviewDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comment?: string;
}

export class ListReviewsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  employee_id?: string;

  @IsOptional()
  @IsIn(['draft', 'submitted', 'acknowledged'])
  status?: 'draft' | 'submitted' | 'acknowledged';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
