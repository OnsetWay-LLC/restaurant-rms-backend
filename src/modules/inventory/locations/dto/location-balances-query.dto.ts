import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsUUID } from 'class-validator';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

/*
 * GET /inventory/location-balances
 */
export class LocationBalancesQueryDto {
  @IsUUID()
  warehouse_id!: string;

  @IsOptional()
  @IsUUID()
  location_id?: string;

  /*
   * true → only stock from before shelves (location_id NULL).
   */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  unassigned?: boolean;

  @IsOptional()
  @IsUUID()
  item_id?: string;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  include_zero?: boolean;
}
