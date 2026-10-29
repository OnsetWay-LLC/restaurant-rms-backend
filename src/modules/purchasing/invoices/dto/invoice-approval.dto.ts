import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class ApproveInvoiceDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class RejectInvoiceDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}
