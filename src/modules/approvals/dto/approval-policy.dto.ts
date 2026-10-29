import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { APPROVAL_DOCUMENT_TYPES } from '../approvals.types';
import type { ApprovalDocumentType } from '../approvals.types';

const upperCode = (item: unknown): unknown =>
  typeof item === 'string' ? item.trim().toUpperCase() : item;

const upperList = ({ value }: { value: unknown }): unknown => {
  if (!Array.isArray(value)) {
    return value;
  }

  const items: unknown[] = value;

  return items.map(upperCode);
};

export class ApprovalLevelDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @Transform(upperList)
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  role_codes?: string[];

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(50)
  @IsUUID('all', { each: true })
  user_ids?: string[];
}

/*
 * PUT /approvals/policies — one policy per document type, or per
 * voucher type for vouchers (voucher_type_id null = every voucher type
 * without its own policy). Levels are replaced as a whole, in order.
 */
export class UpsertApprovalPolicyDto {
  @IsIn([...APPROVAL_DOCUMENT_TYPES])
  document_type!: ApprovalDocumentType;

  @IsOptional()
  @IsUUID()
  voucher_type_id?: string | null;

  @IsBoolean()
  requires_approval!: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => ApprovalLevelDto)
  levels?: ApprovalLevelDto[];
}

export class ApprovalReasonDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}

export class ApprovalNoteDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ListPoliciesQueryDto {
  @IsOptional()
  @IsIn([...APPROVAL_DOCUMENT_TYPES])
  document_type?: ApprovalDocumentType;
}
