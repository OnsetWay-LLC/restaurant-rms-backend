import { Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';

import { APP } from '../sales.constants';

/* ------------------------------------------------------------------ */
/*  Electronic tax invoice (JoFotara / ZATCA) — TAX/EIV, not built yet  */
/* ------------------------------------------------------------------ */

export const SAL_EINVOICE_GATEWAY = Symbol('SAL_EINVOICE_GATEWAY');

export interface EInvoiceRequest {
  kind: 'invoice' | 'credit_note';
  document_id: string;
  document_no: string;
  customer_id: string;
  total_amount: string;
  tax_amount: string;
  currency_code: string;
}

export interface EInvoiceResult {
  e_invoice_id: string | null;
  status: 'not_configured' | 'issued' | 'queued';
}

export interface EInvoiceGateway {
  issue(
    trx: Knex.Transaction,
    request: EInvoiceRequest,
  ): Promise<EInvoiceResult>;
}

/* default: the TAX/EIV module is not wired yet, nothing is issued */
@Injectable()
export class NoopEInvoiceGateway implements EInvoiceGateway {
  private readonly logger = new Logger(NoopEInvoiceGateway.name);

  issue(
    _trx: Knex.Transaction,
    request: EInvoiceRequest,
  ): Promise<EInvoiceResult> {
    this.logger.debug(
      `E-invoice not configured; ${request.kind} ${request.document_no} was not sent.`,
    );

    return Promise.resolve({ e_invoice_id: null, status: 'not_configured' });
  }
}

/* ------------------------------------------------------------------ */
/*  CTR catering contracts — read the operational contract state       */
/* ------------------------------------------------------------------ */

export const SAL_CTR_GATEWAY = Symbol('SAL_CTR_GATEWAY');

export interface CtrContractState {
  /* 'unknown' = the CTR module is not installed, nothing can be verified */
  state: 'signed' | 'not_signed' | 'not_found' | 'unknown';
}

export interface CtrContractGateway {
  stateOf(
    db: Knex | Knex.Transaction,
    operationalContractId: string,
  ): Promise<CtrContractState>;
}

export interface RegclassRow {
  oid: string | null;
}

export interface CtrRow {
  status: string;
}

/*
 * Default: looks for app.ctr_catering_contracts (the CTR table name in the
 * SRS). While CTR does not exist the state is 'unknown' and the accountant
 * must attest that the contract is signed.
 */
@Injectable()
export class TableCtrContractGateway implements CtrContractGateway {
  async stateOf(
    db: Knex | Knex.Transaction,
    operationalContractId: string,
  ): Promise<CtrContractState> {
    const exists = await db.raw<{ rows: RegclassRow[] }>(
      `SELECT to_regclass('${APP}.ctr_catering_contracts')::text AS oid`,
    );

    if (!exists.rows[0]?.oid) return { state: 'unknown' };

    const row = await db('ctr_catering_contracts')
      .withSchema(APP)
      .where({ id: operationalContractId })
      .select<CtrRow[]>('status')
      .first();

    if (!row) return { state: 'not_found' };

    return { state: row.status === 'signed' ? 'signed' : 'not_signed' };
  }
}

/* ------------------------------------------------------------------ */
/*  Statement mail                                                     */
/* ------------------------------------------------------------------ */

export const SAL_STATEMENT_MAILER = Symbol('SAL_STATEMENT_MAILER');

export interface StatementMail {
  to: string;
  customer_name: string;
  date_from: string;
  date_to: string;
  format: 'csv' | 'xlsx';
  filename: string;
  content: string | Buffer;
  /* MIME type of the attachment; csv when omitted */
  content_type?: string;
}

export interface StatementMailer {
  readonly provider: string;
  send(mail: StatementMail): Promise<void>;
}

/* default: nothing leaves the server, the send is logged and recorded */
@Injectable()
export class LogStatementMailer implements StatementMailer {
  readonly provider = 'log';
  private readonly logger = new Logger(LogStatementMailer.name);

  send(mail: StatementMail): Promise<void> {
    this.logger.log(
      `Statement ${mail.filename} for ${mail.customer_name} would be mailed to ${mail.to}.`,
    );

    return Promise.resolve();
  }
}
