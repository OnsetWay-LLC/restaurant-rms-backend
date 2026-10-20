import { IsUUID } from 'class-validator';

export class LinkedTargetsQueryDto {
  @IsUUID()
  source_warehouse_id!: string;
}

export class LinkedSourcesQueryDto {
  @IsUUID()
  target_warehouse_id!: string;
}

export class SupplierTargetsQueryDto {
  @IsUUID()
  supplier_id!: string;
}
