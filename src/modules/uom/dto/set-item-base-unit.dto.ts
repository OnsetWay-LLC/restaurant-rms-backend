import { IsOptional, IsUUID } from 'class-validator';

export class SetItemBaseUnitDto {
  @IsOptional()
  @IsUUID()
  unit_id?: string;
}
