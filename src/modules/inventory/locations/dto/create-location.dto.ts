import { IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';

/*
 * POST /inventory/warehouses/:warehouseId/locations
 */
export class CreateLocationDto {
  /*
   * Shelf number / code, unique inside the warehouse (e.g. A-01).
   */
  @IsString()
  @Matches(/^[A-Za-z0-9._-]{1,30}$/, {
    message: 'code may contain letters, digits, ".", "_" and "-" (max 30)',
  })
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;
}
