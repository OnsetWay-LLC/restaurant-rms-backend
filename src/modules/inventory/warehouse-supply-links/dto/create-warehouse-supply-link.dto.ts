import {
  IsIn,
  IsInt,
  IsOptional,
  IsUUID,
  Min,
  ValidateIf,
} from 'class-validator';

/*
 * source_type 'warehouse' (default): source_warehouse_id required.
 * source_type 'supplier': source_supplier_id = one supplier, or
 * omitted / null = any supplier.
 */
export class CreateWarehouseSupplyLinkDto {
  @IsOptional()
  @IsIn(['warehouse', 'supplier'])
  source_type?: 'warehouse' | 'supplier';

  @ValidateIf(
    (dto: CreateWarehouseSupplyLinkDto) =>
      (dto.source_type ?? 'warehouse') === 'warehouse',
  )
  @IsUUID()
  source_warehouse_id?: string;

  @IsOptional()
  @IsUUID()
  source_supplier_id?: string | null;

  @IsUUID()
  target_warehouse_id!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  priority?: number;
}
