import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type {
  EInvoiceGateway,
  EInvoiceRequest,
  EInvoiceResult,
} from '../sales/gateways/sal-gateways';

import { EinvoiceService } from './einvoice.service';

/*
 * SAL calls this inside the posting transaction (SAL_EINVOICE_GATEWAY).
 * It only QUEUES the document (a savepoint insert, no network), so posting
 * an invoice never waits for - or fails because of - the tax authority.
 * The background job builds and sends it once the posting has committed.
 */
@Injectable()
export class EinvoiceSalGateway implements EInvoiceGateway {
  constructor(private readonly einvoice: EinvoiceService) {}

  async issue(
    trx: Knex.Transaction,
    request: EInvoiceRequest,
  ): Promise<EInvoiceResult> {
    const queued = await this.einvoice.enqueueForSource(
      request.kind === 'invoice' ? 'sal_invoice' : 'sal_credit_note',
      request.document_id,
      trx,
    );

    return {
      e_invoice_id: null,
      status: queued.queued ? 'queued' : 'not_configured',
    };
  }
}
