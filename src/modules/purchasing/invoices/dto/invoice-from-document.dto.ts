import {
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

/*
 * POST /purchasing/invoices/from-receipt/:receiptId and
 * /from-order/:orderId — the lines are the received quantities not yet
 * invoiced.
 */
export class InvoiceFromDocumentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  supplier_invoice_no!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'invoice_date must be YYYY-MM-DD',
  })
  invoice_date!: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'due_date must be YYYY-MM-DD' })
  due_date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
