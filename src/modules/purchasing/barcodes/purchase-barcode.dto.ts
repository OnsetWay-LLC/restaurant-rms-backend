import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

export const PURCHASE_BARCODE_TYPES = [
  'ean13',
  'ean8',
  'upc',
  'code128',
  'gs1_128',
  'qr',
  'other',
] as const;

export type PurchaseBarcodeType = (typeof PURCHASE_BARCODE_TYPES)[number];

const BARCODE_PATTERN = /^[A-Za-z0-9\-.]{3,60}$/;

/*
 * POST /purchasing/suppliers/:supplierId/items/:id/barcodes
 * The item and the unit come from the supplier item.
 */
export class AddSupplierItemBarcodeDto {
  @IsString()
  @Matches(BARCODE_PATTERN, {
    message: 'barcode must be 3-60 letters / digits',
  })
  barcode!: string;

  @IsOptional()
  @IsIn(PURCHASE_BARCODE_TYPES)
  barcode_type?: PurchaseBarcodeType;

  @IsOptional()
  @IsBoolean()
  is_primary?: boolean;

  /* true = the check digit (EAN-13 / EAN-8 / UPC-A) must be valid */
  @IsOptional()
  @IsBoolean()
  validate_checksum?: boolean;
}

/*
 * POST /purchasing/items/:itemId/barcodes
 * The barcode of a purchase unit of the inventory item (any supplier).
 */
export class AddItemBarcodeDto extends AddSupplierItemBarcodeDto {
  @IsUUID()
  uom_id!: string;
}

/* GET /purchasing/lookup?barcode=&supplier_id=&branch_id= */
export class PurchaseLookupQueryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  barcode!: string;

  @IsOptional()
  @IsUUID()
  supplier_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}
