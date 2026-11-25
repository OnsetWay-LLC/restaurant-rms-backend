import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class IssueRemoteCodeDto {
  @IsUUID()
  branch_id!: string;

  /* the permission the code approves, e.g. pos.refund.approve */
  @IsString()
  @Matches(/^[a-z0-9_.-]{3,100}$/)
  permission!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(30)
  minutes?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}
