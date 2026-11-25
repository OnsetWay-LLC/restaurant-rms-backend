import { IsBoolean, IsOptional } from 'class-validator';

/*
 * POST /purchasing/purchase-orders/:id/actions/submit (body is optional)
 * FR-PUR-002: a line below the supplier's minimum order quantity is a
 * warning; send confirm_below_moq=true to go on.
 */
export class SubmitPurchaseOrderDto {
  @IsOptional()
  @IsBoolean()
  confirm_below_moq?: boolean;
}
