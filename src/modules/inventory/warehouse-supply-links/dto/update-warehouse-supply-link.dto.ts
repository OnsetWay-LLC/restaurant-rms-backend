import { IsBoolean, IsInt, IsOptional, Min } from 'class-validator';

export class UpdateWarehouseSupplyLinkDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  priority?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}
