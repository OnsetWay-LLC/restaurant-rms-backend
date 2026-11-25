import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

export class ListRequestsQueryDto {
  @IsUUID()
  branch_id!: string;

  /* default: pending + acknowledged */
  @IsOptional()
  @IsIn(['pending', 'acknowledged', 'resolved', 'cancelled'])
  status?: string;

  /* only the requests assigned to me or waiting unassigned in my sections */
  @IsOptional()
  @IsIn(['true', 'false'])
  mine?: string;
}

export class ListDraftsQueryDto {
  @IsUUID()
  branch_id!: string;

  /* default: submitted */
  @IsOptional()
  @IsIn(['submitted', 'converting', 'converted', 'rejected', 'expired'])
  status?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  mine?: string;
}

export class ConvertDraftDto {
  /* also send the new lines to the kitchen (default false: the waiter reviews first) */
  @IsOptional()
  @IsBoolean()
  send_to_kitchen?: boolean;

  /* attach a customer when the order has none (default: the one found by the guest's phone) */
  @IsOptional()
  @IsUUID()
  customer_id?: string;
}

export class RejectDraftDto {
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  reason!: string;
}

export class ReassignRequestDto {
  @IsUUID()
  user_id!: string;
}

export class CreateTrackerDto {
  @IsUUID()
  order_id!: string;
}
