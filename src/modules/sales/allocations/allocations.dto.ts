import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { PageQueryDto } from '../common/sal-paging';

export class CreateAllocationDto {
  @IsUUID()
  receipt_voucher_id!: string;

  @IsUUID()
  invoice_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  allocated_amount!: number;

  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(100)
  client_generated_id?: string;
}

export class AllocationItemDto {
  @IsUUID()
  invoice_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  amount!: number;
}

export class AutoMatchDto {
  @IsUUID()
  receipt_voucher_id!: string;

  /* limit the match to these invoices (still oldest due date first) */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @IsUUID(undefined, { each: true })
  invoice_ids?: string[];
}

export class PostReceiptAllocationDto {
  /* allocate straight away, oldest due date first */
  @IsOptional()
  auto_allocate?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => AllocationItemDto)
  allocations?: AllocationItemDto[];
}

export class VoidAllocationDto {
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;
}

export class ListAllocationsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  receipt_voucher_id?: string;

  @IsOptional()
  @IsUUID()
  invoice_id?: string;

  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsString()
  include_voided?: string;
}
