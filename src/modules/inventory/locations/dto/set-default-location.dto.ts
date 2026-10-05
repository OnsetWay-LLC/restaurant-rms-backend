import { IsUUID } from 'class-validator';

/*
 * PUT /inventory/items/:itemId/default-locations
 */
export class SetDefaultLocationDto {
  @IsUUID()
  warehouse_id!: string;

  @IsUUID()
  location_id!: string;
}
