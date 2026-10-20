import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { TRANSFER_STATUSES } from '../transfers.types';
import type { TransferStatus } from '../transfers.types';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

export class ListTransfersQueryDto {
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

  @IsOptional()
  @IsIn([...TRANSFER_STATUSES])
  status?: TransferStatus;

  @IsOptional()
  @IsUUID()
  source_warehouse_id?: string;

  @IsOptional()
  @IsUUID()
  destination_warehouse_id?: string;

  /*
   * Source OR destination branch.
   */
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  /*
   * Transfer number.
   */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  search?: string;

  /*
   * Control tower: in transit for more than 24 h or past the expected
   * arrival.
   */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  is_overdue?: boolean;

  /*
   * "My requests": 'me' = created by the current user, or a user id.
   */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  created_by?: string;
}
