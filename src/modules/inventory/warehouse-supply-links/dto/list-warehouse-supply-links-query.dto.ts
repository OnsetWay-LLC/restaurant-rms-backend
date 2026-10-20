import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsUUID } from 'class-validator';

export class ListWarehouseSupplyLinksQueryDto {
  /*
   * Links where this warehouse is the source or the target.
   */
  @IsOptional()
  @IsUUID()
  warehouse_id?: string;

  @IsOptional()
  @IsIn(['warehouse', 'supplier'])
  source_type?: 'warehouse' | 'supplier';

  @IsOptional()
  @IsIn(['auto', 'manual'])
  origin?: 'auto' | 'manual';

  @IsOptional()
  @Transform(({ value }: { value: unknown }): unknown =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean()
  is_active?: boolean;

  /*
   * Supplier links of this supplier (plus the "any supplier" ones).
   */
  @IsOptional()
  @IsUUID()
  supplier_id?: string;
}
