import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { assertBranchCanIssue } from '../../organization/ext/tax-identities/branch-legal-identity';
import type {
  NeutralInvoice,
  NeutralLine,
  NeutralParty,
  NeutralPaymentMethod,
  NeutralReference,
} from '../adapters/adapter.types';
import {
  asRecord,
  asString,
  DeferredError,
  toDateString,
} from '../common/ein-types';
import type { DocumentRow } from '../common/ein-types';
import {
  APP,
  CREDIT_TOLERANCE,
  ERR,
  ORIGINAL_FAILED_DEFER_SECONDS,
  ORIGINAL_QUEUE_GRACE_MINUTES,
  SOURCE_KIND,
} from '../einvoicing.constants';
import type { DocumentKind, SourceType } from '../einvoicing.constants';

import {
  engineLineToNeutral,
  lineName,
  serviceChargeLines,
} from './engine-lines';
import type { EngineLineResult, ServiceDraft } from './engine-lines';
import {
  adjustmentLine,
  cumulativeCheck,
  proportionalShares,
} from './refund-shares';
import type { SaleLineFigures } from './refund-shares';

/*
 * Reads the sale (POS invoice / refund, SAL invoice / credit note) and turns
 * it into a NeutralInvoice. Read only: it never writes to the sale tables.
 */

export interface SourceHeader {
  branch_id: string;
  local_number: string;
  kind: DocumentKind;
  /* false while the sale is not final (a SAL invoice that is not posted yet) */
  ready: boolean;
  /* when the sale was made (null when unknown) */
  occurred_at: Date | null;
}

/* what reference() found about the original invoice of a credit note */
interface OriginalRef {
  documentId: string;
  total_amount: string;
  reference: NeutralReference;
}

export interface MappedInvoice {
  neutral: NeutralInvoice;
  ref_document_id: string | null;
}

export interface MapperOptions {
  service_charge_label: string;
}

type Db = Knex | Knex.Transaction;

interface BranchRow {
  id: string;
  code: string;
  name: string;
  country_code: string;
}

interface ProfileRow {
  name: string;
  legal_name: string | null;
  tax_number: string | null;
  country_code: string;
  phone: string | null;
  email: string | null;
}

interface TaxSnapshot {
  quantity: string;
  unit_price: string;
  discount_amount: string;
  gross_amount: string;
  net_amount: string;
  service_charge_amount: string;
  sales_tax_amount: string;
  exempted_tax_amount: string;
  tax_treatment: string;
  rate: string;
}

interface PosSnapshotLine {
  id: string;
  name: string;
  modifiers?: { name: string }[];
  tax: TaxSnapshot | null;
}

interface PosSnapshot {
  lines: PosSnapshotLine[];
  payments?: { method: string }[];
}

interface PosInvoiceRow {
  id: string;
  branch_id: string;
  invoice_no: string;
  business_date: string | Date;
  issued_at: Date;
  currency_code: string;
  customer_id: string | null;
  subtotal: string;
  sales_tax: string;
  grand_total: string;
  snapshot: unknown;
}

interface PosRefundRow {
  id: string;
  invoice_id: string;
  branch_id: string;
  refund_no: string;
  business_date: string | Date;
  created_at: Date;
  currency_code: string;
  customer_id: string | null;
  amount: string;
  net_amount: string;
  tax_amount: string;
  reason_code: string;
  reason: string | null;
  status: string;
}

interface PosRefundLineRow {
  order_line_id: string;
  quantity: string;
  net_amount: string;
  tax_amount: string;
  service_charge_amount: string;
}

interface CrmCustomerRow {
  name: string;
  phone: string;
  email: string | null;
  anonymized_at: Date | null;
}

interface SalInvoiceRow {
  id: string;
  branch_id: string;
  invoice_no: string;
  customer_id: string;
  status: string;
  invoice_date: string | Date;
  currency_code: string;
  subtotal_amount: string;
  tax_amount: string;
  total_amount: string;
  tax_exemption_id: string | null;
  po_reference: string | null;
  notes: string | null;
  posted_at: Date | null;
  created_at: Date;
  voided_at: Date | null;
  void_reason: string | null;
}

interface SalInvoiceLineRow {
  id: string;
  line_no: number;
  description: string | null;
  item_name: string | null;
  qty: string;
  free_qty: string;
  unit_price: string;
  discount_amount: string;
  line_subtotal: string;
  line_service_amount: string;
  line_tax_amount: string;
  tax_group_code: string | null;
  tax_rate: string | null;
}

interface SalCreditNoteRow {
  id: string;
  branch_id: string;
  credit_note_no: string;
  invoice_id: string;
  customer_id: string;
  status: string;
  credit_date: string | Date;
  reason: string;
  currency_code: string;
  subtotal_amount: string;
  tax_amount: string;
  total_amount: string;
  posted_at: Date | null;
  created_at: Date;
}

interface SalCreditLineRow {
  invoice_line_id: string;
  qty: string;
  line_amount: string;
  line_service_amount: string;
  line_tax_amount: string;
}

interface SalCustomerRow {
  legal_name_ar: string;
  legal_name_en: string | null;
  tax_registration_no: string | null;
  billing_address: unknown;
}

const UNIT_CODE = 'PCE';
const DEFER_SECONDS = 300;

function validationError(message: string): UnprocessableEntityException {
  return new UnprocessableEntityException({
    code: ERR.VALIDATION_FAILED,
    message,
    errors: [{ field: 'source', code: 'EIN_SOURCE_DATA', message }],
  });
}

@Injectable()
export class EinMapperService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ headers ------------------------------ */

  async header(
    type: SourceType,
    id: string,
    db: Db = this.db(),
  ): Promise<SourceHeader | null> {
    switch (type) {
      case 'pos_invoice': {
        const row = await db('pos_invoices')
          .withSchema(APP)
          .where({ id })
          .select<{ branch_id: string; invoice_no: string; issued_at: Date }[]>(
            'branch_id',
            'invoice_no',
            'issued_at',
          )
          .first();

        return row
          ? {
              branch_id: row.branch_id,
              local_number: row.invoice_no,
              kind: SOURCE_KIND[type],
              ready: true,
              occurred_at: row.issued_at,
            }
          : null;
      }
      case 'pos_refund': {
        const row = await db('pos_refunds')
          .withSchema(APP)
          .where({ id })
          .select<
            {
              branch_id: string;
              refund_no: string;
              status: string;
              created_at: Date;
            }[]
          >('branch_id', 'refund_no', 'status', 'created_at')
          .first();

        return row
          ? {
              branch_id: row.branch_id,
              local_number: row.refund_no,
              kind: SOURCE_KIND[type],
              ready: row.status === 'completed',
              occurred_at: row.created_at,
            }
          : null;
      }
      case 'sal_invoice': {
        const row = await db('sal_invoices')
          .withSchema(APP)
          .where({ id })
          .select<
            {
              branch_id: string;
              invoice_no: string;
              status: string;
              posted_at: Date | null;
              created_at: Date;
            }[]
          >('branch_id', 'invoice_no', 'status', 'posted_at', 'created_at')
          .first();

        return row
          ? {
              branch_id: row.branch_id,
              local_number: row.invoice_no,
              kind: SOURCE_KIND[type],
              ready: row.status === 'posted',
              occurred_at: row.posted_at ?? row.created_at,
            }
          : null;
      }
      case 'sal_invoice_void': {
        const row = await db('sal_invoices')
          .withSchema(APP)
          .where({ id })
          .select<
            {
              branch_id: string;
              invoice_no: string;
              status: string;
              voided_at: Date | null;
              created_at: Date;
            }[]
          >('branch_id', 'invoice_no', 'status', 'voided_at', 'created_at')
          .first();

        return row
          ? {
              branch_id: row.branch_id,
              local_number: `${row.invoice_no}-V`,
              kind: SOURCE_KIND[type],
              ready: row.status === 'reversed',
              occurred_at: row.voided_at ?? row.created_at,
            }
          : null;
      }
      case 'sal_credit_note': {
        const row = await db('sal_credit_notes')
          .withSchema(APP)
          .where({ id })
          .select<
            {
              branch_id: string;
              credit_note_no: string;
              status: string;
              posted_at: Date | null;
              created_at: Date;
            }[]
          >('branch_id', 'credit_note_no', 'status', 'posted_at', 'created_at')
          .first();

        return row
          ? {
              branch_id: row.branch_id,
              local_number: row.credit_note_no,
              kind: SOURCE_KIND[type],
              ready: row.status === 'posted',
              occurred_at: row.posted_at ?? row.created_at,
            }
          : null;
      }
    }
  }

  /* ------------------------------- build ------------------------------- */

  build(
    doc: DocumentRow,
    icv: number | null,
    options: MapperOptions,
    db: Db = this.db(),
  ): Promise<MappedInvoice> {
    switch (doc.source_type) {
      case 'pos_invoice':
        return this.buildPosInvoice(doc, icv, options, db);
      case 'pos_refund':
        return this.buildPosRefund(doc, icv, options, db);
      case 'sal_invoice':
        return this.buildSalInvoice(doc, icv, options, db);
      case 'sal_credit_note':
        return this.buildSalCreditNote(doc, icv, options, db);
      case 'sal_invoice_void':
        return this.buildSalInvoiceVoid(doc, icv, options, db);
    }
  }

  /* ------------------------ original / dependents ------------------------ */

  /* the invoice a credit note source credits (null for an invoice source) */
  async originalOf(
    type: SourceType,
    id: string,
    db: Db = this.db(),
  ): Promise<{ type: SourceType; id: string } | null> {
    if (type === 'pos_refund') {
      const row = await db('pos_refunds')
        .withSchema(APP)
        .where({ id })
        .select<{ invoice_id: string }[]>('invoice_id')
        .first();

      return row ? { type: 'pos_invoice', id: row.invoice_id } : null;
    }

    if (type === 'sal_credit_note') {
      const row = await db('sal_credit_notes')
        .withSchema(APP)
        .where({ id })
        .select<{ invoice_id: string }[]>('invoice_id')
        .first();

      return row ? { type: 'sal_invoice', id: row.invoice_id } : null;
    }

    if (type === 'sal_invoice_void') return { type: 'sal_invoice', id };

    return null;
  }

  /* the credit note documents that depend on an invoice document */
  async creditDocumentsOf(
    invoiceType: SourceType,
    invoiceId: string,
    db: Db = this.db(),
  ): Promise<DocumentRow[]> {
    if (invoiceType === 'pos_invoice') {
      const found = await db.raw<{ rows: DocumentRow[] }>(
        `SELECT d.* FROM ${APP}.ein_documents d
           JOIN ${APP}.pos_refunds r ON r.id = d.source_id
          WHERE d.source_type = 'pos_refund' AND r.invoice_id = ?`,
        [invoiceId],
      );

      return found.rows;
    }

    if (invoiceType === 'sal_invoice') {
      const found = await db.raw<{ rows: DocumentRow[] }>(
        `SELECT d.* FROM ${APP}.ein_documents d
           JOIN ${APP}.sal_credit_notes c ON c.id = d.source_id
          WHERE d.source_type = 'sal_credit_note' AND c.invoice_id = ?
         UNION ALL
         SELECT d.* FROM ${APP}.ein_documents d
          WHERE d.source_type = 'sal_invoice_void' AND d.source_id = ?`,
        [invoiceId, invoiceId],
      );

      return found.rows;
    }

    return [];
  }

  /* ------------------------------ parties ------------------------------ */

  private async sellerOf(
    branchId: string,
    db: Db,
  ): Promise<{ branch: BranchRow; seller: NeutralParty }> {
    const branch = await db('branches')
      .withSchema(APP)
      .where({ id: branchId })
      .select<BranchRow[]>('id', 'code', 'name', 'country_code')
      .first();

    if (!branch) {
      throw new NotFoundException({
        code: ERR.SOURCE_NOT_FOUND,
        message: 'The branch of the sale was not found.',
      });
    }

    const profile = await db('restaurant_profile')
      .withSchema(APP)
      .select<ProfileRow[]>(
        'name',
        'legal_name',
        'tax_number',
        'country_code',
        'phone',
        'email',
      )
      .first();

    /*
     * O1 (FR-ORG-022 / BR-ORG-20): the seller is the branch's own legal
     * identity valid today; a franchise without one is refused
     * (422 TAX_IDENTITY_REQUIRED), the others fall back to the company.
     */
    const identity = await assertBranchCanIssue(db, branchId);
    const ownIdentity = identity.source === 'branch_tax_identity';

    return {
      branch,
      seller: {
        legal_name: ownIdentity
          ? identity.legal_name
          : (profile?.legal_name ?? profile?.name ?? null),
        tax_number: ownIdentity
          ? identity.tax_number
          : (profile?.tax_number ?? null),
        identification: null,
        address: {
          line1: null,
          city: null,
          region_code: null,
          postal_code: null,
          country_code: branch.country_code,
        },
        phone: profile?.phone ?? null,
        email: profile?.email ?? null,
      },
    };
  }

  private async crmBuyer(
    customerId: string | null,
    countryCode: string,
    db: Db,
  ): Promise<NeutralParty | null> {
    if (!customerId) return null;

    const customer = await db('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .select<CrmCustomerRow[]>('name', 'phone', 'email', 'anonymized_at')
      .first();

    if (!customer || customer.anonymized_at) return null;

    return {
      legal_name: customer.name,
      tax_number: null,
      identification: null,
      address: {
        line1: null,
        city: null,
        region_code: null,
        postal_code: null,
        country_code: countryCode,
      },
      phone: customer.phone,
      email: customer.email,
    };
  }

  private async salBuyer(
    customerId: string,
    countryCode: string,
    db: Db,
  ): Promise<NeutralParty | null> {
    const customer = await db('sal_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .select<SalCustomerRow[]>(
        'legal_name_ar',
        'legal_name_en',
        'tax_registration_no',
        'billing_address',
      )
      .first();

    if (!customer) return null;

    const address = asRecord(customer.billing_address);
    const tax = customer.tax_registration_no;

    return {
      legal_name: customer.legal_name_en ?? customer.legal_name_ar,
      tax_number: tax,
      identification: tax ? { scheme: 'TN', value: tax } : null,
      address: {
        line1: asString(address?.line1) ?? asString(address?.street),
        city: asString(address?.city),
        region_code: asString(address?.region_code),
        postal_code: asString(address?.postal_code),
        country_code: countryCode,
        building_number: asString(address?.building_number),
        district: asString(address?.district),
      },
      phone: asString(address?.phone),
      email: null,
    };
  }

  /*
   * The e-invoice document of the original invoice of a credit note.
   *   accepted                      -> the reference
   *   queued / being sent           -> wait (EIN_ORIGINAL_NOT_ACCEPTED)
   *   failed / rejected             -> wait, look again in an hour (EIN_ORIGINAL_FAILED):
   *                                    fix + resubmit the invoice, or cancel it (the pair is cancelled)
   *   no document, sale is recent   -> wait for the hook / sweep (EIN_ORIGINAL_NOT_QUEUED)
   *   no document, older sale       -> failed, never retried (EIN_ORIGINAL_NOT_FOUND):
   *                                    manual path = report-original, or cancel
   *   cancelled                     -> failed EIN_ORIGINAL_NOT_FOUND
   */
  private async reference(
    originalType: SourceType,
    originalId: string,
    issueDate: string | null,
    reason: string,
    countryCode: string,
    soldAt: Date | null,
    db: Db,
  ): Promise<OriginalRef> {
    const original = await db('ein_documents')
      .withSchema(APP)
      .where({
        source_type: originalType,
        source_id: originalId,
        document_kind: 'invoice',
      })
      .select<DocumentRow[]>('*')
      .first();

    if (!original) {
      const settings = await db('ein_country_settings')
        .withSchema(APP)
        .where({ country_code: countryCode })
        .select<{ enabled_at: Date | null }[]>('enabled_at')
        .first();
      const enabledAt = settings?.enabled_at ?? null;
      const recent =
        soldAt !== null &&
        Date.now() - soldAt.getTime() <
          ORIGINAL_QUEUE_GRACE_MINUTES * 60 * 1000;

      if (
        enabledAt &&
        soldAt &&
        soldAt.getTime() >= enabledAt.getTime() &&
        recent
      ) {
        throw new DeferredError(
          ERR.ORIGINAL_NOT_QUEUED,
          'The original invoice has not been queued for the authority yet; waiting for it.',
          DEFER_SECONDS,
        );
      }

      throw new UnprocessableEntityException({
        code: ERR.ORIGINAL_NOT_FOUND,
        message:
          'The original invoice was never sent to the authority (it was issued before e-invoicing was enabled), so it cannot be credited there. ' +
          'Report the original late (POST documents/:id/actions/report-original) or cancel this credit note with a reason.',
      });
    }

    if (original.status === 'cancelled') {
      throw new UnprocessableEntityException({
        code: ERR.ORIGINAL_NOT_FOUND,
        message:
          'The original e-invoice document was cancelled, so there is nothing to credit at the authority. Cancel this credit note too.',
      });
    }

    if (original.status === 'failed' || original.status === 'rejected') {
      throw new DeferredError(
        ERR.ORIGINAL_FAILED,
        `The original invoice ${original.local_number} is ${original.status} (${original.last_error_code ?? 'no code'}); the credit note waits until it is accepted. Fix and resubmit the invoice, or cancel it (this credit note is cancelled with it).`,
        ORIGINAL_FAILED_DEFER_SECONDS,
      );
    }

    if (original.status !== 'accepted') {
      throw new DeferredError(
        ERR.ORIGINAL_NOT_ACCEPTED,
        `Waiting for the original invoice ${original.local_number} to be accepted (it is ${original.status}).`,
        DEFER_SECONDS,
      );
    }

    return {
      documentId: original.id,
      total_amount: original.total_amount ?? '0',
      reference: {
        local_number: original.local_number,
        uuid: original.uuid,
        issue_date: issueDate,
        total_amount: original.total_amount ?? '0',
        reason,
        authority_reference: original.authority_reference,
      },
    };
  }

  /*
   * Several credit notes of one invoice never add up to more than the invoice
   * (plus the authority rounding). The other credit notes are the documents
   * that already point at the same original and were not cancelled.
   */
  private async assertWithinOriginal(
    original: OriginalRef,
    documentId: string,
    thisTotal: string,
    db: Db,
  ): Promise<void> {
    const row = await db('ein_documents')
      .withSchema(APP)
      .where({
        ref_document_id: original.documentId,
        document_kind: 'credit_note',
      })
      .whereNot({ id: documentId })
      .whereNot({ status: 'cancelled' })
      .whereNotNull('total_amount')
      .sum({ total: 'total_amount' })
      .first<{ total: string | null } | undefined>();
    const result = cumulativeCheck(
      original.total_amount,
      row?.total ?? '0',
      thisTotal,
      CREDIT_TOLERANCE,
    );

    if (!result.ok) {
      throw new UnprocessableEntityException({
        code: ERR.CREDIT_EXCEEDS_ORIGINAL,
        message: `The credit notes of this invoice would exceed it (still creditable: ${result.remaining}).`,
        errors: [
          {
            field: 'total',
            code: ERR.CREDIT_EXCEEDS_ORIGINAL,
            message: `This credit note is ${thisTotal}; only ${result.remaining} of the invoice is left.`,
          },
        ],
      });
    }
  }

  /* ----------------------------- POS invoice ----------------------------- */

  private paymentMethodOf(snapshot: PosSnapshot): NeutralPaymentMethod {
    const methods = (snapshot.payments ?? []).map((p) => p.method);

    if (methods.includes('on_account')) return 'credit';
    if (methods.length > 0 && methods.every((m) => m === 'card')) return 'card';

    return 'cash';
  }

  private posLines(
    snapshot: PosSnapshot,
    shares: Map<
      string,
      { quantity: string; net: string; tax: string; charge: string }
    > | null,
    options: MapperOptions,
  ): NeutralLine[] {
    const drafts: ServiceDraft[] = [];
    const lines: NeutralLine[] = [];
    let lineNo = 1;

    for (const line of snapshot.lines) {
      const tax = line.tax;

      if (!tax)
        throw validationError(`Sale line "${line.name}" has no tax figures.`);

      const share = shares ? shares.get(line.id) : undefined;

      if (shares && !share) continue;

      const result: EngineLineResult = engineLineToNeutral(
        {
          name: lineName(
            line.name,
            (line.modifiers ?? []).map((m) => m.name),
          ),
          quantity: tax.quantity,
          unit_price: tax.unit_price,
          discount_amount: tax.discount_amount,
          gross_amount: tax.gross_amount,
          net_amount: tax.net_amount,
          exempted_tax_amount: tax.exempted_tax_amount,
          tax_treatment: tax.tax_treatment,
          rate: tax.rate,
        },
        share
          ? {
              quantity: share.quantity,
              net: share.net,
              tax: share.tax,
              service_charge: share.charge,
            }
          : {
              quantity: tax.quantity,
              net: tax.net_amount,
              tax: tax.sales_tax_amount,
              service_charge: tax.service_charge_amount,
            },
        UNIT_CODE,
      );

      lines.push({ ...result.line, line_no: lineNo });
      lineNo += 1;

      if (result.service) drafts.push(result.service);
    }

    return [
      ...lines,
      ...serviceChargeLines(
        drafts,
        options.service_charge_label,
        lineNo,
        UNIT_CODE,
      ),
    ];
  }

  private async posInvoice(id: string, db: Db): Promise<PosInvoiceRow> {
    const row = await db('pos_invoices')
      .withSchema(APP)
      .where({ id })
      .select<PosInvoiceRow[]>(
        'id',
        'branch_id',
        'invoice_no',
        'business_date',
        'issued_at',
        'currency_code',
        'customer_id',
        'subtotal',
        'sales_tax',
        'grand_total',
        'snapshot',
      )
      .first();

    if (!row) {
      throw new NotFoundException({
        code: ERR.SOURCE_NOT_FOUND,
        message: 'The POS invoice was not found.',
      });
    }

    return row;
  }

  private async buildPosInvoice(
    doc: DocumentRow,
    icv: number | null,
    options: MapperOptions,
    db: Db,
  ): Promise<MappedInvoice> {
    const invoice = await this.posInvoice(doc.source_id, db);
    const snapshot = invoice.snapshot as PosSnapshot;
    const { branch, seller } = await this.sellerOf(invoice.branch_id, db);
    const lines = this.posLines(snapshot, null, options);

    return {
      ref_document_id: null,
      neutral: {
        document_kind: 'invoice',
        source_type: 'pos_invoice',
        source_id: invoice.id,
        branch_id: branch.id,
        branch_code: branch.code,
        branch_name: branch.name,
        local_number: invoice.invoice_no,
        uuid: doc.uuid,
        icv,
        issue_date: toDateString(invoice.business_date),
        issue_datetime: invoice.issued_at.toISOString(),
        currency_code: invoice.currency_code,
        payment_method: this.paymentMethodOf(snapshot),
        seller,
        buyer: await this.crmBuyer(
          invoice.customer_id,
          branch.country_code,
          db,
        ),
        lines,
        notes: null,
        reference: null,
        source_totals: {
          net: invoice.subtotal,
          tax: invoice.sales_tax,
          total: invoice.grand_total,
        },
      },
    };
  }

  /* ----------------------------- POS refund ----------------------------- */

  private async buildPosRefund(
    doc: DocumentRow,
    icv: number | null,
    options: MapperOptions,
    db: Db,
  ): Promise<MappedInvoice> {
    const refund = await db('pos_refunds')
      .withSchema(APP)
      .where({ id: doc.source_id })
      .select<PosRefundRow[]>(
        'id',
        'invoice_id',
        'branch_id',
        'refund_no',
        'business_date',
        'created_at',
        'currency_code',
        'customer_id',
        'amount',
        'net_amount',
        'tax_amount',
        'reason_code',
        'reason',
        'status',
      )
      .first();

    if (!refund) {
      throw new NotFoundException({
        code: ERR.SOURCE_NOT_FOUND,
        message: 'The POS refund was not found.',
      });
    }

    const refundLines = await db('pos_refund_lines')
      .withSchema(APP)
      .where({ refund_id: refund.id })
      .select<PosRefundLineRow[]>(
        'order_line_id',
        'quantity',
        'net_amount',
        'tax_amount',
        'service_charge_amount',
      );
    const invoice = await this.posInvoice(refund.invoice_id, db);
    const snapshot = invoice.snapshot as PosSnapshot;
    const { branch, seller } = await this.sellerOf(refund.branch_id, db);
    const shares = new Map(
      refundLines.map((l) => [
        l.order_line_id,
        {
          quantity: l.quantity,
          net: l.net_amount,
          tax: l.tax_amount,
          charge: l.service_charge_amount,
        },
      ]),
    );
    /* normal case: the line shares the POS stored (lines, or an amount spread over all lines) */
    const lines =
      refundLines.length > 0
        ? this.posLines(snapshot, shares, options)
        : this.fallbackRefundLines(snapshot, refund, invoice, options);
    const original = await this.reference(
      'pos_invoice',
      invoice.id,
      toDateString(invoice.business_date),
      refund.reason ?? refund.reason_code,
      branch.country_code,
      invoice.issued_at,
      db,
    );

    await this.assertWithinOriginal(original, doc.id, refund.amount, db);

    const net = lines.reduce(
      (s, l) => s.plus(l.source_net_amount),
      new Decimal(0),
    );
    const tax = lines.reduce(
      (s, l) => s.plus(l.source_tax_amount),
      new Decimal(0),
    );

    return {
      ref_document_id: original.documentId,
      neutral: {
        document_kind: 'credit_note',
        source_type: 'pos_refund',
        source_id: refund.id,
        branch_id: branch.id,
        branch_code: branch.code,
        branch_name: branch.name,
        local_number: refund.refund_no,
        uuid: doc.uuid,
        icv,
        issue_date: toDateString(refund.business_date),
        issue_datetime: refund.created_at.toISOString(),
        currency_code: refund.currency_code,
        payment_method: this.paymentMethodOf(snapshot),
        seller,
        buyer: await this.crmBuyer(
          refund.customer_id ?? invoice.customer_id,
          branch.country_code,
          db,
        ),
        lines,
        notes: null,
        reference: original.reference,
        source_totals: {
          net: net.toFixed(4),
          tax: tax.toFixed(4),
          total: refund.amount,
        },
      },
    };
  }

  /*
   * A refund that has no stored line shares (an amount refund from before the
   * lines were stored): spread the amount over the lines of the sale in
   * proportion (tax and service charge follow); when the sale has no usable
   * tax figures, ONE "refund adjustment" line with the tax split of the refund.
   * Lines are tax exclusive; the totals add up to the refund amount.
   */
  private fallbackRefundLines(
    snapshot: PosSnapshot,
    refund: PosRefundRow,
    invoice: PosInvoiceRow,
    options: MapperOptions,
  ): NeutralLine[] {
    const figures: SaleLineFigures[] = [];

    for (const line of snapshot.lines) {
      if (line.tax) {
        figures.push({
          id: line.id,
          quantity: line.tax.quantity,
          net: line.tax.net_amount,
          tax: line.tax.sales_tax_amount,
          service_charge: line.tax.service_charge_amount,
        });
      }
    }

    if (figures.length > 0 && figures.length === snapshot.lines.length) {
      const parts = proportionalShares(
        figures,
        refund.amount,
        invoice.grand_total,
      );
      const shares = new Map<
        string,
        { quantity: string; net: string; tax: string; charge: string }
      >();

      for (const part of parts) {
        const sum = new Decimal(part.net).plus(part.tax).plus(part.charge);

        if (sum.gt(0)) {
          shares.set(part.line_id, {
            quantity: part.quantity,
            net: part.net,
            tax: part.tax,
            charge: part.charge,
          });
        }
      }

      return this.posLines(snapshot, shares, options);
    }

    const netOfTax = new Decimal(refund.amount).minus(refund.tax_amount);

    return [
      adjustmentLine({
        lineNo: 1,
        label: 'Refund adjustment',
        unitCode: UNIT_CODE,
        net: netOfTax.toFixed(4),
        tax: refund.tax_amount,
      }),
    ];
  }

  /* ----------------------------- SAL invoice ----------------------------- */

  private async taxTreatments(db: Db): Promise<Map<string, string>> {
    const rows = await db('tax_groups')
      .withSchema(APP)
      .select<{ code: string; tax_treatment: string }[]>(
        'code',
        'tax_treatment',
      );

    return new Map(rows.map((r) => [r.code, r.tax_treatment]));
  }

  private salLines(
    lines: SalInvoiceLineRow[],
    treatments: Map<string, string>,
    exempted: boolean,
    shares: Map<
      string,
      { quantity: string; net: string; tax: string; charge: string }
    > | null,
    options: MapperOptions,
  ): NeutralLine[] {
    const drafts: ServiceDraft[] = [];
    const result: NeutralLine[] = [];
    let lineNo = 1;

    for (const line of lines) {
      const share = shares ? shares.get(line.id) : undefined;

      if (shares && !share) continue;

      const mapped = engineLineToNeutral(
        {
          name: lineName(
            line.description ?? line.item_name ?? `Item ${line.line_no}`,
            [],
          ),
          quantity: line.qty,
          unit_price: line.unit_price,
          discount_amount: line.discount_amount,
          gross_amount: null,
          net_amount: line.line_subtotal,
          exempted_tax_amount: exempted ? '1' : '0',
          tax_treatment:
            (line.tax_group_code
              ? treatments.get(line.tax_group_code)
              : undefined) ?? 'standard',
          rate: line.tax_rate ?? '0',
        },
        share
          ? {
              quantity: share.quantity,
              net: share.net,
              tax: share.tax,
              service_charge: share.charge,
            }
          : {
              quantity: line.qty,
              net: line.line_subtotal,
              tax: line.line_tax_amount,
              service_charge: line.line_service_amount,
            },
        UNIT_CODE,
      );

      result.push({ ...mapped.line, line_no: lineNo });
      lineNo += 1;

      if (mapped.service) drafts.push(mapped.service);

      /* free goods: a line at price 0 and tax 0 (not in the tax base) */
      if (!shares && new Decimal(line.free_qty).gt(0)) {
        const free = engineLineToNeutral(
          {
            name: lineName(
              line.description ?? line.item_name ?? `Item ${line.line_no}`,
              [],
            ),
            quantity: line.free_qty,
            unit_price: '0',
            discount_amount: '0',
            gross_amount: null,
            net_amount: '0',
            exempted_tax_amount: '0',
            tax_treatment: 'standard',
            rate: '0',
          },
          {
            quantity: line.free_qty,
            net: '0',
            tax: '0',
            service_charge: '0',
          },
          UNIT_CODE,
        );

        result.push({ ...free.line, line_no: lineNo });
        lineNo += 1;
      }
    }

    return [
      ...result,
      ...serviceChargeLines(
        drafts,
        options.service_charge_label,
        lineNo,
        UNIT_CODE,
      ),
    ];
  }

  private async salInvoiceLines(
    invoiceId: string,
    db: Db,
  ): Promise<SalInvoiceLineRow[]> {
    const rows = await db('sal_invoice_lines as l')
      .withSchema(APP)
      .leftJoin('mnu_items as i', 'i.id', 'l.item_id')
      .where('l.invoice_id', invoiceId)
      .orderBy('l.line_no')
      .select<SalInvoiceLineRow[]>(
        'l.id',
        'l.line_no',
        'l.description',
        'i.name as item_name',
        'l.qty',
        'l.free_qty',
        'l.unit_price',
        'l.discount_amount',
        'l.line_subtotal',
        'l.line_service_amount',
        'l.line_tax_amount',
        'l.tax_group_code',
        'l.tax_rate',
      );

    return rows;
  }

  private async salInvoice(id: string, db: Db): Promise<SalInvoiceRow> {
    const row = await db('sal_invoices')
      .withSchema(APP)
      .where({ id })
      .select<SalInvoiceRow[]>(
        'id',
        'branch_id',
        'invoice_no',
        'customer_id',
        'status',
        'invoice_date',
        'currency_code',
        'subtotal_amount',
        'tax_amount',
        'total_amount',
        'tax_exemption_id',
        'po_reference',
        'notes',
        'posted_at',
        'created_at',
        'voided_at',
        'void_reason',
      )
      .first();

    if (!row) {
      throw new NotFoundException({
        code: ERR.SOURCE_NOT_FOUND,
        message: 'The sales invoice was not found.',
      });
    }

    return row;
  }

  private async buildSalInvoice(
    doc: DocumentRow,
    icv: number | null,
    options: MapperOptions,
    db: Db,
  ): Promise<MappedInvoice> {
    const invoice = await this.salInvoice(doc.source_id, db);

    if (invoice.status !== 'posted') {
      throw new DeferredError(
        ERR.SOURCE_NOT_READY,
        `The sales invoice is ${invoice.status}, it is sent once it is posted.`,
        DEFER_SECONDS,
      );
    }

    const { branch, seller } = await this.sellerOf(invoice.branch_id, db);
    const rows = await this.salInvoiceLines(invoice.id, db);
    const lines = this.salLines(
      rows,
      await this.taxTreatments(db),
      invoice.tax_exemption_id !== null,
      null,
      options,
    );
    const notes = [
      invoice.notes,
      invoice.po_reference ? `PO ${invoice.po_reference}` : null,
    ]
      .filter((n): n is string => Boolean(n))
      .join(' - ');

    return {
      ref_document_id: null,
      neutral: {
        document_kind: 'invoice',
        source_type: 'sal_invoice',
        source_id: invoice.id,
        branch_id: branch.id,
        branch_code: branch.code,
        branch_name: branch.name,
        local_number: invoice.invoice_no,
        uuid: doc.uuid,
        icv,
        issue_date: toDateString(invoice.invoice_date),
        issue_datetime: (invoice.posted_at ?? invoice.created_at).toISOString(),
        currency_code: invoice.currency_code,
        payment_method: 'credit',
        seller,
        buyer: await this.salBuyer(
          invoice.customer_id,
          branch.country_code,
          db,
        ),
        lines,
        notes: notes.length > 0 ? notes : null,
        reference: null,
        source_totals: {
          net: invoice.subtotal_amount,
          tax: invoice.tax_amount,
          total: invoice.total_amount,
        },
      },
    };
  }

  private async buildSalCreditNote(
    doc: DocumentRow,
    icv: number | null,
    options: MapperOptions,
    db: Db,
  ): Promise<MappedInvoice> {
    const note = await db('sal_credit_notes')
      .withSchema(APP)
      .where({ id: doc.source_id })
      .select<SalCreditNoteRow[]>(
        'id',
        'branch_id',
        'credit_note_no',
        'invoice_id',
        'customer_id',
        'status',
        'credit_date',
        'reason',
        'currency_code',
        'subtotal_amount',
        'tax_amount',
        'total_amount',
        'posted_at',
        'created_at',
      )
      .first();

    if (!note) {
      throw new NotFoundException({
        code: ERR.SOURCE_NOT_FOUND,
        message: 'The credit note was not found.',
      });
    }

    if (note.status !== 'posted') {
      throw new DeferredError(
        ERR.SOURCE_NOT_READY,
        `The credit note is ${note.status}, it is sent once it is posted.`,
        DEFER_SECONDS,
      );
    }

    const invoice = await this.salInvoice(note.invoice_id, db);
    const noteLines = await db('sal_credit_note_lines')
      .withSchema(APP)
      .where({ credit_note_id: note.id })
      .select<SalCreditLineRow[]>(
        'invoice_line_id',
        'qty',
        'line_amount',
        'line_service_amount',
        'line_tax_amount',
      );
    const { branch, seller } = await this.sellerOf(note.branch_id, db);
    const shares = new Map(
      noteLines.map((l) => [
        l.invoice_line_id,
        {
          quantity: l.qty,
          net: l.line_amount,
          tax: l.line_tax_amount,
          charge: l.line_service_amount,
        },
      ]),
    );
    const lines = this.salLines(
      await this.salInvoiceLines(invoice.id, db),
      await this.taxTreatments(db),
      invoice.tax_exemption_id !== null,
      shares,
      options,
    );
    const original = await this.reference(
      'sal_invoice',
      invoice.id,
      toDateString(invoice.invoice_date),
      note.reason,
      branch.country_code,
      invoice.posted_at ?? invoice.created_at,
      db,
    );

    await this.assertWithinOriginal(original, doc.id, note.total_amount, db);

    return {
      ref_document_id: original.documentId,
      neutral: {
        document_kind: 'credit_note',
        source_type: 'sal_credit_note',
        source_id: note.id,
        branch_id: branch.id,
        branch_code: branch.code,
        branch_name: branch.name,
        local_number: note.credit_note_no,
        uuid: doc.uuid,
        icv,
        issue_date: toDateString(note.credit_date),
        issue_datetime: (note.posted_at ?? note.created_at).toISOString(),
        currency_code: note.currency_code,
        payment_method: 'credit',
        seller,
        buyer: await this.salBuyer(note.customer_id, branch.country_code, db),
        lines,
        notes: null,
        reference: original.reference,
        source_totals: {
          net: note.subtotal_amount,
          tax: note.tax_amount,
          total: note.total_amount,
        },
      },
    };
  }

  /*
   * A posted SAL invoice that was voided AFTER the authority accepted it: the
   * authority cannot delete an accepted invoice, so a credit note for the
   * whole invoice (all lines) reverses it.
   */
  private async buildSalInvoiceVoid(
    doc: DocumentRow,
    icv: number | null,
    options: MapperOptions,
    db: Db,
  ): Promise<MappedInvoice> {
    const invoice = await this.salInvoice(doc.source_id, db);

    if (invoice.status !== 'reversed') {
      throw new DeferredError(
        ERR.SOURCE_NOT_READY,
        `The sales invoice is ${invoice.status}, the reversal is sent once it is voided.`,
        DEFER_SECONDS,
      );
    }

    const { branch, seller } = await this.sellerOf(invoice.branch_id, db);
    const rows = await this.salInvoiceLines(invoice.id, db);
    const lines = this.salLines(
      rows,
      await this.taxTreatments(db),
      invoice.tax_exemption_id !== null,
      null,
      options,
    );
    const voidedAt = invoice.voided_at ?? invoice.created_at;
    const original = await this.reference(
      'sal_invoice',
      invoice.id,
      toDateString(invoice.invoice_date),
      invoice.void_reason ?? 'Invoice voided',
      branch.country_code,
      invoice.posted_at ?? invoice.created_at,
      db,
    );

    return {
      ref_document_id: original.documentId,
      neutral: {
        document_kind: 'credit_note',
        source_type: 'sal_invoice_void',
        source_id: invoice.id,
        branch_id: branch.id,
        branch_code: branch.code,
        branch_name: branch.name,
        local_number: doc.local_number,
        uuid: doc.uuid,
        icv,
        issue_date: toDateString(voidedAt),
        issue_datetime: voidedAt.toISOString(),
        currency_code: invoice.currency_code,
        payment_method: 'credit',
        seller,
        buyer: await this.salBuyer(
          invoice.customer_id,
          branch.country_code,
          db,
        ),
        lines,
        notes: null,
        reference: original.reference,
        source_totals: {
          net: invoice.subtotal_amount,
          tax: invoice.tax_amount,
          total: invoice.total_amount,
        },
      },
    };
  }
}
