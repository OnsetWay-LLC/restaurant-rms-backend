import { IsOptional, IsUUID } from 'class-validator';

export class SetItemDefaultUnitsDto {
  @IsOptional()
  @IsUUID()
  purchase_unit_id?: string | null;

  @IsOptional()
  @IsUUID()
  issue_unit_id?: string | null;

  @IsOptional()
  @IsUUID()
  sale_unit_id?: string | null;
}
