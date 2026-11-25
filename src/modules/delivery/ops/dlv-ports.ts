import { Injectable, Logger } from '@nestjs/common';

import type {
  PlatformOutboundPort,
  TaxInvoicePort,
  TaxInvoiceRequest,
} from './ops.common';

/* default: nothing leaves the server; the calls are only logged */
@Injectable()
export class LogPlatformOutbound implements PlatformOutboundPort {
  private readonly logger = new Logger('DlvPlatformOutbound');

  accepted(providerCode: string, externalOrderId: string, prep: number): void {
    this.logger.log(`[${providerCode}] accept ${externalOrderId} prep=${prep}`);
  }

  rejected(
    providerCode: string,
    externalOrderId: string,
    reason: string,
  ): void {
    this.logger.log(`[${providerCode}] reject ${externalOrderId} ${reason}`);
  }

  cancelled(
    providerCode: string,
    externalOrderId: string,
    reason: string,
  ): void {
    this.logger.log(`[${providerCode}] cancel ${externalOrderId} ${reason}`);
  }
}

/* default: the request stays pending until the e-invoicing wiring answers */
@Injectable()
export class PendingTaxInvoicePort implements TaxInvoicePort {
  submit(
    request: TaxInvoiceRequest,
  ): Promise<{ status: 'pending'; document_ref: null }> {
    void request;

    return Promise.resolve({ status: 'pending', document_ref: null });
  }
}
