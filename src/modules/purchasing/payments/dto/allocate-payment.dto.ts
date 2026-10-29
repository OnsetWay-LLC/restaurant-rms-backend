import { IsUUID, Matches } from 'class-validator';

import { MONEY_PATTERN } from './create-supplier-payment.dto';

/* POST /purchasing/invoices/:id/allocate */
export class AllocatePaymentDto {
  @IsUUID()
  cash_voucher_id!: string;

  @Matches(MONEY_PATTERN, {
    message: 'amount must be a positive number with at most 4 decimals',
  })
  amount!: string;
}
