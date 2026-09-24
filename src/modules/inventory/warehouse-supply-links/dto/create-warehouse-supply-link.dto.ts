import { IsInt, IsOptional, IsUUID, Min } from 'class-validator';

export class CreateWarehouseSupplyLinkDto {
  @IsUUID()
  source_warehouse_id!: string;

  @IsUUID()
  target_warehouse_id!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  priority?: number;
}
