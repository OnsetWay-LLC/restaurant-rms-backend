import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

/*
 * FR-ADV-012 — account_id: the cash box / bank account paid from.
 */
export class DisburseAdvanceDto {
  @IsUUID()
  account_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;
}
