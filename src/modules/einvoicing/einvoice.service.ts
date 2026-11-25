import { randomUUID } from 'crypto';

import {
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import { OrderEventsService } from '../pos/orders/order-events.service';

import type {
  AdapterMessage,
  AdapterSettings,
  BuiltDocument,
  DocumentIdentity,
  EinvoiceAdapter,
  SubmitResult,
} from './adapters/adapter.types';
import { EinvoiceAdapterRegistry } from './adapters/adapter-registry.service';
import { PlannedAdapter } from './adapters/planned-adapter';
import { loadRetryPolicy } from './common/ein-policy';
import { backoffSeconds, maxAttemptsOf } from './common/ein-retry';
import { DeferredError, errorInfo } from './common/ein-types';
import type { ChainRow, DocumentRow, SettingsRow } from './common/ein-types';
import { EIN_HTTP_CLIENT } from './common/http-client';
import type { HttpClient } from './common/http-client';
import { becameFinal, resolveQr } from './documents/ein-qr';
import { EinMapperService } from './documents/ein-mapper.service';
import { APP, CLAIM_SECONDS, ERR, SOURCE_KIND } from './einvoicing.constants';
import type { DocumentStatus, SourceType } from './einvoicing.constants';
import { EinSettingsService } from './settings/ein-settings.service';

type Db = Knex | Knex.Transaction;

export interface EnqueueResult {
  queued: boolean;
  document_id: string | null;
  reason: string | null;
}

/* what the cashier screen / the printed invoice needs about the QR of a sale */
export interface QrResult {
  enabled: boolean;
  /* true while the printed QR is only the PENDING-EINV placeholder */
  is_placeholder: boolean;
  qr_payload: string;
  status: DocumentStatus | null;
  document_id: string | null;
  authority_reference: string | null;
  country_code: string | null;
}

/* the field added to POS / SAL invoice, credit note and refund responses */
export interface EinvoiceView {
  enabled: boolean;
  status: DocumentStatus | null;
  is_placeholder: boolean;
  qr_payload: string;
  authority_reference: string | null;
}

/* an adapter may compute a legal QR before submission (Saudi simplified invoices) */
interface AdapterQr {
  qr_payload?: string | null;
  qr_is_final?: boolean;
}

/* retry interval of a document that has a reporting deadline (Saudi: 24 hours) */
const DEADLINE_RETRY_SECONDS = 30 * 60;

/* what the SAL tables show in e_invoice_status */
const SAL_STATUS: Record<DocumentStatus, string> = {
  draft: 'draft',
  pending: 'queued',
  submitted: 'submitted',
  accepted: 'accepted',
  rejected: 'rejected',
  failed: 'failed',
  cancelled: 'cancelled',
};

interface SweepSpec {
  type: SourceType;
  table: string;
  time: string;
  condition: string;
}

const SWEEPS: SweepSpec[] = [
  {
    type: 'pos_invoice',
    table: 'pos_invoices',
    time: 'i.issued_at',
    condition: '',
  },
  {
    type: 'pos_refund',
    table: 'pos_refunds',
    time: 'i.created_at',
    condition: "AND i.status = 'completed'",
  },
  {
    type: 'sal_invoice',
    table: 'sal_invoices',
    time: 'i.posted_at',
    condition: "AND i.status = 'posted'",
  },
  {
    type: 'sal_credit_note',
    table: 'sal_credit_notes',
    time: 'i.posted_at',
    condition: "AND i.status = 'posted'",
  },
];

/* the sweep leaves very young sales to the normal hook */
const SWEEP_GRACE_MINUTES = 3;
const SWEEP_BATCH = 100;

/*
 * EIN core. Country neutral: it queues documents, builds them through the
 * adapter of the branch country, sends them, and keeps the answer.
 *
 * Fail-open rule: nothing here may make a sale fail. enqueueForSource never
 * throws; the sending happens later (job / manual) and a failure only changes
 * the status of the e-invoice document.
 */
@Injectable()
export class EinvoiceService {
  private readonly logger = new Logger(EinvoiceService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly registry: EinvoiceAdapterRegistry,
    private readonly settings: EinSettingsService,
    private readonly mapper: EinMapperService,
    @Inject(EIN_HTTP_CLIENT) private readonly http: HttpClient,
    private readonly orderEvents: OrderEventsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ enqueue ------------------------------ */

  /*
   * Queue the e-invoice of a sale. NEVER throws. Pass the sale transaction
   * to queue atomically with it (the insert runs in a savepoint, so a problem
   * here cannot abort the sale); without a transaction it just inserts.
   * Only queues when the country of the branch is implemented and enabled.
   */
  async enqueueForSource(
    sourceType: SourceType,
    sourceId: string,
    trx?: Knex.Transaction,
  ): Promise<EnqueueResult> {
    try {
      if (trx) {
        return await trx.transaction((savepoint) =>
          this.enqueue(sourceType, sourceId, savepoint),
        );
      }

      return await this.enqueue(sourceType, sourceId, this.db());
    } catch (error) {
      this.logger.error(
        `E-invoice for ${sourceType} ${sourceId} was not queued: ${errorInfo(error, ERR.INTERNAL).message}`,
      );

      return { queued: false, document_id: null, reason: 'error' };
    }
  }

  private async enqueue(
    sourceType: SourceType,
    sourceId: string,
    db: Db,
  ): Promise<EnqueueResult> {
    const header = await this.mapper.header(sourceType, sourceId, db);

    if (!header)
      return { queued: false, document_id: null, reason: 'source_not_found' };

    const target = await this.registry.getForBranch(header.branch_id);

    if (!target?.adapter?.implemented || !target.settings?.enabled) {
      return { queued: false, document_id: null, reason: ERR.NOT_ENABLED };
    }

    return this.insertDocument(
      db,
      sourceType,
      sourceId,
      header.branch_id,
      target.country_code,
      header.local_number,
    );
  }

  private async insertDocument(
    db: Db,
    sourceType: SourceType,
    sourceId: string,
    branchId: string,
    countryCode: string,
    localNumber: string,
  ): Promise<EnqueueResult> {
    const inserted = await db('ein_documents')
      .withSchema(APP)
      .insert({
        source_type: sourceType,
        source_id: sourceId,
        branch_id: branchId,
        country_code: countryCode,
        document_kind: SOURCE_KIND[sourceType],
        local_number: localNumber,
        uuid: randomUUID(),
        status: 'pending',
        next_attempt_at: new Date(),
      })
      .onConflict(['source_type', 'source_id', 'document_kind'])
      .ignore()
      .returning<{ id: string }[]>('id');

    if (inserted.length > 0) {
      return { queued: true, document_id: inserted[0].id, reason: null };
    }

    const existing = await db('ein_documents')
      .withSchema(APP)
      .where({
        source_type: sourceType,
        source_id: sourceId,
        document_kind: SOURCE_KIND[sourceType],
      })
      .select<{ id: string }[]>('id')
      .first();

    return {
      queued: false,
      document_id: existing?.id ?? null,
      reason: 'exists',
    };
  }

  /* manual "create and submit" of a sale (POST documents/actions/submit-for) */
  async submitFor(
    sourceType: SourceType,
    sourceId: string,
    userId: string,
    assertBranch: (branchId: string) => void,
  ): Promise<DocumentRow> {
    const header = await this.mapper.header(sourceType, sourceId);

    if (!header) {
      throw new NotFoundException({
        code: ERR.SOURCE_NOT_FOUND,
        message: 'The sale was not found.',
      });
    }

    assertBranch(header.branch_id);

    if (!header.ready) {
      throw new UnprocessableEntityException({
        code: ERR.SOURCE_NOT_READY,
        message:
          'The sale is not final yet (an invoice or credit note must be posted).',
      });
    }

    const target = await this.registry.getForBranch(header.branch_id);

    if (!target?.adapter) {
      throw new NotFoundException({
        code: ERR.COUNTRY_UNKNOWN,
        message: `No e-invoicing adapter is registered for ${target?.country_code ?? 'this country'}.`,
      });
    }

    if (target.adapter instanceof PlannedAdapter)
      throw target.adapter.notImplementedError();

    if (!target.adapter.implemented) {
      throw new UnprocessableEntityException({
        code: ERR.COUNTRY_NOT_IMPLEMENTED,
        message: `E-invoicing for ${target.adapter.displayName} is not implemented yet.`,
      });
    }

    if (!target.settings?.enabled) {
      throw new UnprocessableEntityException({
        code: ERR.NOT_ENABLED,
        message: `E-invoicing is not enabled for ${target.country_code}.`,
      });
    }

    const created = await this.insertDocument(
      this.db(),
      sourceType,
      sourceId,
      header.branch_id,
      target.country_code,
      header.local_number,
    );

    if (!created.queued || !created.document_id) {
      throw new ConflictException({
        code: ERR.DOCUMENT_EXISTS,
        message:
          'This sale already has an e-invoice document. Use retry or resubmit.',
        document_id: created.document_id,
      });
    }

    await this.audit(
      this.db(),
      created.document_id,
      target.country_code,
      'submit_for',
      userId,
      {
        source_type: sourceType,
        source_id: sourceId,
      },
    );

    return this.process(created.document_id);
  }

  /* ------------------------------ actions ------------------------------ */

  async requireDocument(id: string, db: Db = this.db()): Promise<DocumentRow> {
    const row = await db('ein_documents')
      .withSchema(APP)
      .where({ id })
      .select<DocumentRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: ERR.DOCUMENT_NOT_FOUND,
        message: 'E-invoice document was not found.',
      });
    }

    return row;
  }

  private assertEditable(doc: DocumentRow): void {
    if (doc.status === 'accepted') {
      throw new ConflictException({
        code: ERR.DOCUMENT_ACCEPTED_IMMUTABLE,
        message:
          'An accepted e-invoice cannot be changed. Issue a credit note to correct it.',
      });
    }

    if (doc.status === 'cancelled') {
      throw new ConflictException({
        code: ERR.DOCUMENT_STATE_INVALID,
        message: 'This e-invoice document is cancelled.',
      });
    }
  }

  /* send the stored payload again (pending / failed / draft / waiting for status) */
  async retry(id: string, userId: string): Promise<DocumentRow> {
    const doc = await this.requireDocument(id);

    this.assertEditable(doc);

    if (doc.status === 'rejected') {
      throw new ConflictException({
        code: ERR.DOCUMENT_STATE_INVALID,
        message:
          'The authority rejected this document; fix the cause and use resubmit (it rebuilds the document).',
      });
    }

    await this.db()('ein_documents')
      .withSchema(APP)
      .where({ id })
      .update({
        status: doc.status === 'submitted' ? 'submitted' : 'pending',
        auto_attempts: 0,
        next_attempt_at: new Date(),
        claimed_until: null,
        updated_at: new Date(),
      });
    await this.audit(this.db(), id, doc.country_code, 'retry', userId, {
      from_status: doc.status,
    });

    return doc.status === 'submitted' ? this.poll(id) : this.process(id);
  }

  /*
   * Rebuild the document from the sale (fresh buyer data, tax ...) and send
   * it. The uuid, the local number and the ICV stay the same.
   */
  async resubmit(id: string, userId: string): Promise<DocumentRow> {
    const doc = await this.requireDocument(id);

    this.assertEditable(doc);

    if (doc.status === 'submitted') {
      throw new ConflictException({
        code: ERR.DOCUMENT_STATE_INVALID,
        message: 'The authority is still processing this document.',
      });
    }

    /*
     * A chain authority (Saudi) never accepts a UUID / ICV twice: a document that
     * was already built is re-issued with a new identity (the old ICV stays in the
     * chain and the QR printed for the old one is replaced).
     */
    const reissue =
      this.registry.get(doc.country_code)?.newIdentityOnResubmit === true &&
      doc.icv !== null;

    await this.db()('ein_documents')
      .withSchema(APP)
      .where({ id })
      .update({
        status: 'pending',
        request_payload: null,
        ...(reissue
          ? {
              uuid: randomUUID(),
              icv: null,
              document_hash: null,
              deadline_at: null,
              qr_payload: null,
              qr_is_final: false,
            }
          : {}),
        auto_attempts: 0,
        next_attempt_at: new Date(),
        claimed_until: null,
        updated_at: new Date(),
      });
    await this.audit(this.db(), id, doc.country_code, 'resubmit', userId, {
      from_status: doc.status,
    });

    return this.process(id);
  }

  async cancel(
    id: string,
    reason: string,
    userId: string | null,
  ): Promise<DocumentRow> {
    const doc = await this.requireDocument(id);

    if (doc.status === 'accepted') {
      throw new ConflictException({
        code: ERR.DOCUMENT_ACCEPTED_IMMUTABLE,
        message:
          'An accepted e-invoice cannot be cancelled. Issue a credit note instead.',
      });
    }

    if (doc.status === 'cancelled') return doc;

    if (doc.status === 'submitted') {
      const adapter = this.registry.get(doc.country_code);

      if (!adapter?.cancel) {
        throw new UnprocessableEntityException({
          code: ERR.CANCEL_NOT_SUPPORTED,
          message:
            'This authority does not support cancelling a submitted document.',
        });
      }

      const target = await this.registry.getForBranch(doc.branch_id);
      const result = await adapter.cancel({
        document: this.identity(doc, doc.submission_attempts),
        credentials: this.settings.credentialsOf(target?.settings ?? null),
        settings: this.adapterSettings(target?.settings ?? null),
        http: this.http,
        reason,
      });

      if (!result.cancelled) {
        throw new UnprocessableEntityException({
          code: ERR.CANCEL_NOT_SUPPORTED,
          message:
            result.messages[0]?.message ??
            'The authority refused the cancellation.',
        });
      }
    }

    await this.db()('ein_documents').withSchema(APP).where({ id }).update({
      status: 'cancelled',
      claimed_until: null,
      next_attempt_at: null,
      last_error_code: 'EIN_CANCELLED',
      last_error_message: reason,
      updated_at: new Date(),
    });
    await this.audit(this.db(), id, doc.country_code, 'cancel', userId, {
      reason,
      from_status: doc.status,
    });

    const updated = await this.requireDocument(id);

    await this.syncSource(updated);

    /* an invoice the authority never accepted is gone: its waiting credit notes go with it */
    if (doc.document_kind === 'invoice') {
      await this.cancelDependents(updated, reason, userId);
    }

    return updated;
  }

  private async cancelDependents(
    invoice: DocumentRow,
    reason: string,
    userId: string | null,
  ): Promise<void> {
    try {
      const dependents = await this.mapper.creditDocumentsOf(
        invoice.source_type,
        invoice.source_id,
      );

      for (const dep of dependents) {
        if (dep.status === 'accepted' || dep.status === 'cancelled') continue;

        try {
          await this.cancel(
            dep.id,
            `Original invoice ${invoice.local_number} was cancelled: ${reason}`.slice(
              0,
              500,
            ),
            userId,
          );
        } catch (error) {
          this.logger.warn(
            `Credit note document ${dep.id} was not cancelled with its invoice: ${errorInfo(error, ERR.INTERNAL).message}`,
          );
        }
      }
    } catch (error) {
      this.logger.warn(
        `Dependents of ${invoice.id} were not cancelled: ${String(error)}`,
      );
    }
  }

  /*
   * Manual path for EIN_ORIGINAL_NOT_FOUND (the invoice was issued before the
   * country was enabled): queue the ORIGINAL invoice for the authority now
   * (late report) and put the credit note back in the queue; it waits until
   * the original is accepted.
   */
  async reportOriginal(
    id: string,
    userId: string,
    assertBranch: (branchId: string) => void,
  ): Promise<DocumentRow> {
    const doc = await this.requireDocument(id);

    assertBranch(doc.branch_id);

    if (doc.document_kind !== 'credit_note') {
      throw new ConflictException({
        code: ERR.NOT_A_CREDIT_NOTE,
        message:
          'Only a credit note document has an original invoice to report.',
      });
    }

    if (
      doc.status !== 'failed' ||
      doc.last_error_code !== ERR.ORIGINAL_NOT_FOUND
    ) {
      throw new ConflictException({
        code: ERR.DOCUMENT_STATE_INVALID,
        message:
          'This credit note is not waiting for a missing original invoice.',
      });
    }

    const original = await this.mapper.originalOf(
      doc.source_type,
      doc.source_id,
    );
    const header = original
      ? await this.mapper.header(original.type, original.id)
      : null;

    if (!original || !header) {
      throw new NotFoundException({
        code: ERR.SOURCE_NOT_FOUND,
        message: 'The original sale of this credit note was not found.',
      });
    }

    const created = await this.insertDocument(
      this.db(),
      original.type,
      original.id,
      header.branch_id,
      doc.country_code,
      header.local_number,
    );

    if (!created.queued) {
      throw new ConflictException({
        code: ERR.DOCUMENT_EXISTS,
        message:
          'The original invoice already has an e-invoice document. Retry or resubmit this credit note after it is accepted.',
        document_id: created.document_id,
      });
    }

    await this.db()('ein_documents')
      .withSchema(APP)
      .where({ id })
      .update({
        status: 'pending',
        request_payload: null,
        auto_attempts: 0,
        next_attempt_at: new Date(Date.now() + 60 * 1000),
        claimed_until: null,
        updated_at: new Date(),
      });
    await this.audit(
      this.db(),
      id,
      doc.country_code,
      'report_original',
      userId,
      {
        original_document_id: created.document_id,
        original_source_type: original.type,
        original_source_id: original.id,
      },
    );

    return this.requireDocument(id);
  }

  /*
   * A posted SAL invoice was voided. Never throws.
   *   not accepted / not sent yet -> the invoice document is cancelled (credit notes with it)
   *   accepted or being processed -> a full credit note document (source sal_invoice_void)
   *   no document                 -> nothing to do
   */
  async onSalInvoiceVoided(
    invoiceId: string,
    userId: string | null,
  ): Promise<EnqueueResult> {
    try {
      const doc = await this.db()('ein_documents')
        .withSchema(APP)
        .where({
          source_type: 'sal_invoice',
          source_id: invoiceId,
          document_kind: 'invoice',
        })
        .select<DocumentRow[]>('*')
        .first();

      if (!doc)
        return { queued: false, document_id: null, reason: 'no_document' };

      if (doc.status === 'cancelled') {
        return {
          queued: false,
          document_id: doc.id,
          reason: 'already_cancelled',
        };
      }

      if (doc.status !== 'accepted' && doc.status !== 'submitted') {
        await this.cancel(
          doc.id,
          'The invoice was voided before the authority accepted it.',
          userId,
        );

        return {
          queued: false,
          document_id: doc.id,
          reason: 'invoice_document_cancelled',
        };
      }

      return await this.enqueue('sal_invoice_void', invoiceId, this.db());
    } catch (error) {
      this.logger.error(
        `E-invoice reversal of SAL invoice ${invoiceId} was not queued: ${errorInfo(error, ERR.INTERNAL).message}`,
      );

      return { queued: false, document_id: null, reason: 'error' };
    }
  }

  /* --------------------------------- QR --------------------------------- */

  /*
   * The QR of a sale for the printed invoice. NEVER throws: on any problem it
   * answers enabled:false (the sale must always be readable and printable).
   *   no e-invoicing for the country and no document -> enabled:false, no QR
   *   everything else until the authority answers     -> placeholder (is_placeholder:true)
   *   accepted / adapter-final                        -> the real QR
   */
  async qrFor(sourceType: SourceType, sourceId: string): Promise<QrResult> {
    const off: QrResult = {
      enabled: false,
      is_placeholder: false,
      qr_payload: '',
      status: null,
      document_id: null,
      authority_reference: null,
      country_code: null,
    };

    try {
      const header = await this.mapper.header(sourceType, sourceId);

      if (!header) return off;

      const doc = await this.db()('ein_documents')
        .withSchema(APP)
        .where({
          source_type: sourceType,
          source_id: sourceId,
          document_kind: SOURCE_KIND[sourceType],
        })
        .select<DocumentRow[]>('*')
        .first();
      const target = await this.registry.getForBranch(header.branch_id);

      if (!doc) {
        if (!target?.adapter?.implemented || !target.settings?.enabled)
          return off;

        const enabledAt = target.settings.enabled_at;

        /* a sale made before the country was enabled is never reported */
        if (
          enabledAt &&
          header.occurred_at &&
          header.occurred_at.getTime() < enabledAt.getTime()
        ) {
          return off;
        }
      }

      const country = doc?.country_code ?? target?.country_code ?? '';
      const state = resolveQr({
        country_code: country,
        local_number: doc?.local_number ?? header.local_number,
        source_id: sourceId,
        document: doc
          ? {
              status: doc.status,
              uuid: doc.uuid,
              qr_payload: doc.qr_payload,
              qr_is_final: doc.qr_is_final,
            }
          : null,
      });

      return {
        enabled: true,
        is_placeholder: state.is_placeholder,
        qr_payload: state.qr_payload,
        status: doc?.status ?? 'pending',
        document_id: doc?.id ?? null,
        authority_reference: doc?.authority_reference ?? null,
        country_code: country,
      };
    } catch (error) {
      this.logger.warn(
        `QR of ${sourceType} ${sourceId} could not be read: ${errorInfo(error, ERR.INTERNAL).message}`,
      );

      return off;
    }
  }

  /* the `einvoice` field of POS / SAL responses (never throws) */
  async viewFor(
    sourceType: SourceType,
    sourceId: string,
  ): Promise<EinvoiceView> {
    const qr = await this.qrFor(sourceType, sourceId);

    return {
      enabled: qr.enabled,
      status: qr.status,
      is_placeholder: qr.is_placeholder,
      qr_payload: qr.qr_payload,
      authority_reference: qr.authority_reference,
    };
  }

  /*
   * The QR turned from placeholder into the real one: audit line
   * 'einvoice_qr_final' and, for a POS sale, the same line in the order trail
   * so the cashier screen (which reads the trail) refreshes. Never throws.
   */
  private async qrFinal(doc: DocumentRow): Promise<void> {
    try {
      await this.audit(
        this.db(),
        doc.id,
        doc.country_code,
        'einvoice_qr_final',
        null,
        {
          source_type: doc.source_type,
          source_id: doc.source_id,
          local_number: doc.local_number,
          authority_reference: doc.authority_reference,
        },
      );
    } catch (error) {
      this.logger.warn(`QR audit of ${doc.id} failed: ${String(error)}`);
    }

    try {
      const origin =
        doc.source_type === 'pos_invoice'
          ? await this.db()('pos_invoices')
              .withSchema(APP)
              .where({ id: doc.source_id })
              .select<{ order_id: string; actor: string }[]>(
                'order_id',
                this.db().raw('issued_by as actor'),
              )
              .first()
          : doc.source_type === 'pos_refund'
            ? await this.db()('pos_refunds')
                .withSchema(APP)
                .where({ id: doc.source_id })
                .select<{ order_id: string; actor: string }[]>(
                  'order_id',
                  this.db().raw('created_by as actor'),
                )
                .first()
            : undefined;

      if (!origin) return;

      await this.db().transaction(async (trx) => {
        /* the trail is a hash chain: the order row lock serializes it */
        await trx('pos_orders')
          .withSchema(APP)
          .where({ id: origin.order_id })
          .forUpdate()
          .select<{ id: string }[]>('id')
          .first();
        await this.orderEvents.append(
          trx,
          origin.order_id,
          'einvoice_qr_final',
          origin.actor,
          {
            source_type: doc.source_type,
            source_id: doc.source_id,
            document_id: doc.id,
            local_number: doc.local_number,
            authority_reference: doc.authority_reference,
          },
        );
      });
    } catch (error) {
      this.logger.warn(`QR order event of ${doc.id} failed: ${String(error)}`);
    }
  }

  /* an invoice document was accepted: its waiting credit notes try again now */
  private async wakeDependents(invoice: DocumentRow): Promise<void> {
    if (invoice.document_kind !== 'invoice') return;

    try {
      const dependents = await this.mapper.creditDocumentsOf(
        invoice.source_type,
        invoice.source_id,
      );

      for (const dep of dependents) {
        if (dep.status !== 'pending') continue;

        await this.db()('ein_documents')
          .withSchema(APP)
          .where({ id: dep.id, status: 'pending' })
          .update({ next_attempt_at: new Date(), updated_at: new Date() });
      }
    } catch (error) {
      this.logger.warn(
        `Credit notes waiting for ${invoice.id} were not woken: ${String(error)}`,
      );
    }
  }

  /* --------------------------- processing core --------------------------- */

  private adapterSettings(row: SettingsRow | null): AdapterSettings {
    return {
      environment: row?.environment ?? 'sandbox',
      config: row?.config ?? {},
    };
  }

  private identity(doc: DocumentRow, attemptNo: number): DocumentIdentity {
    return {
      id: doc.id,
      uuid: doc.uuid,
      local_number: doc.local_number,
      kind: doc.document_kind,
      country_code: doc.country_code,
      icv: doc.icv,
      attempt_no: attemptNo,
      authority_reference: doc.authority_reference,
    };
  }

  /* take the document for this process (a crashed claim expires after 5 minutes) */
  private async claim(
    id: string,
    status: DocumentStatus,
  ): Promise<DocumentRow | null> {
    const rows = await this.db()('ein_documents')
      .withSchema(APP)
      .where({ id, status })
      .where((builder) => {
        void builder
          .whereNull('claimed_until')
          .orWhere('claimed_until', '<', this.db().fn.now());
      })
      .update({
        claimed_until: new Date(Date.now() + CLAIM_SECONDS * 1000),
      })
      .returning<DocumentRow[]>('*');

    return rows.length > 0 ? rows[0] : null;
  }

  /*
   * Build (when needed) and send one pending document. Returns the document
   * as it is afterwards. Never throws for network / authority problems.
   */
  async process(id: string): Promise<DocumentRow> {
    const claimed = await this.claim(id, 'pending');

    if (!claimed) return this.requireDocument(id);

    try {
      await this.run(claimed);
    } catch (error) {
      const info = errorInfo(error, ERR.INTERNAL);

      this.logger.error(`E-invoice ${id}: ${info.message}`);
      await this.recordTransient(claimed, info.code, info.message);
    }

    return this.requireDocument(id);
  }

  /* ask the authority for the final status of a 'submitted' document */
  async poll(id: string): Promise<DocumentRow> {
    const claimed = await this.claim(id, 'submitted');

    if (!claimed) return this.requireDocument(id);

    try {
      const target = await this.registry.getForBranch(claimed.branch_id);
      const adapter = target?.adapter;

      if (!adapter?.getStatus || !target?.settings) {
        await this.release(claimed.id, 3600);

        return this.requireDocument(id);
      }

      const result = await adapter.getStatus({
        document: this.identity(claimed, claimed.submission_attempts + 1),
        credentials: this.settings.credentialsOf(target.settings),
        settings: this.adapterSettings(target.settings),
        http: this.http,
      });

      await this.applyResult(
        claimed,
        claimed.submission_attempts + 1,
        result,
        target.settings,
      );
    } catch (error) {
      const info = errorInfo(error, ERR.INTERNAL);

      this.logger.error(`E-invoice status poll ${id}: ${info.message}`);
      await this.release(claimed.id, 300);
    }

    return this.requireDocument(id);
  }

  private async release(id: string, delaySeconds: number): Promise<void> {
    await this.db()('ein_documents')
      .withSchema(APP)
      .where({ id })
      .update({
        claimed_until: null,
        next_attempt_at: new Date(Date.now() + delaySeconds * 1000),
      });
  }

  private async run(claimed: DocumentRow): Promise<void> {
    let doc = claimed;
    const target = await this.registry.getForBranch(doc.branch_id);

    if (!target?.adapter?.implemented) {
      await this.defer(
        doc,
        ERR.COUNTRY_NOT_IMPLEMENTED,
        `No e-invoicing adapter is implemented for ${doc.country_code}.`,
        3600,
      );

      return;
    }

    const adapter = target.adapter;
    const row = target.settings;

    if (!row?.enabled) {
      await this.defer(
        doc,
        ERR.NOT_ENABLED,
        `E-invoicing is not enabled for ${doc.country_code}.`,
        600,
      );

      return;
    }

    const settings = this.adapterSettings(row);
    let credentials: Record<string, string>;

    try {
      credentials = this.settings.credentialsOf(row);
    } catch {
      await this.defer(
        doc,
        ERR.SECRET_KEY_MISSING,
        'The stored credentials cannot be decrypted (EIN_SECRET_KEY missing or changed).',
        600,
      );

      return;
    }

    const check = adapter.validateSettings(settings, credentials);

    if (!check.ok) {
      await this.defer(
        doc,
        ERR.SETTINGS_INVALID,
        check.errors.map((e) => e.message).join(' '),
        600,
      );

      return;
    }

    if (doc.request_payload === null) {
      try {
        const before = doc;

        doc = await this.build(doc, adapter, settings, credentials);

        /* a legal QR computed before submission (adapter) is final from now on */
        if (becameFinal(before, doc)) await this.qrFinal(doc);
      } catch (error) {
        if (error instanceof DeferredError) {
          await this.defer(doc, error.code, error.message, error.delaySeconds);

          return;
        }

        if (error instanceof HttpException) {
          const info = errorInfo(error, ERR.VALIDATION_FAILED);

          await this.fail(doc, info.code, info.message, info.details);

          return;
        }

        throw error;
      }
    }

    const payload = doc.request_payload ?? '';
    const built: BuiltDocument = {
      format: payload.trimStart().startsWith('<') ? 'xml' : 'json',
      content: payload,
      content_type: payload.trimStart().startsWith('<')
        ? 'application/xml'
        : 'application/json',
      totals: {
        net: doc.net_amount ?? '0',
        tax: doc.tax_amount ?? '0',
        total: doc.total_amount ?? '0',
      },
    };
    const attemptNo = doc.submission_attempts + 1;

    await this.db()('ein_attempts')
      .withSchema(APP)
      .insert({ document_id: doc.id, attempt_no: attemptNo });

    let result: SubmitResult;

    try {
      result = await adapter.submit({
        document: this.identity(doc, attemptNo),
        built,
        credentials,
        settings,
        http: this.http,
      });
    } catch (error) {
      result = {
        outcome: 'transient_error',
        http_status: null,
        authority_reference: null,
        qr_payload: null,
        messages: [
          {
            code: ERR.NETWORK,
            message: errorInfo(error, ERR.NETWORK).message,
            category: 'network',
            severity: 'error',
          },
        ],
        raw_response: null,
      };
    }

    await this.applyResult(doc, attemptNo, result, row);
  }

  /*
   * Build phase in ONE transaction: lock the document, take the next ICV when
   * the country needs it, map the sale, build the payload, store it. A failure
   * rolls the counter back, so the ICV sequence has no gaps.
   */
  private async build(
    doc: DocumentRow,
    adapter: EinvoiceAdapter,
    settings: AdapterSettings,
    credentials: Record<string, string>,
  ): Promise<DocumentRow> {
    const label =
      typeof settings.config.service_charge_label === 'string' &&
      settings.config.service_charge_label.length > 0
        ? settings.config.service_charge_label
        : 'Service charge';

    return this.db().transaction(async (trx) => {
      const locked = await trx('ein_documents')
        .withSchema(APP)
        .where({ id: doc.id })
        .forUpdate()
        .select<DocumentRow[]>('*')
        .first();

      if (!locked) {
        throw new NotFoundException({
          code: ERR.DOCUMENT_NOT_FOUND,
          message: 'E-invoice document was not found.',
        });
      }

      /* bigint columns come back from pg as strings */
      let icv = locked.icv === null ? null : Number(locked.icv);
      let previousHash: string | null = null;
      let chain: ChainRow | null = null;

      if (adapter.hashChain) {
        /* the chain row is locked until this transaction ends: ICV and PIH stay gapless */
        chain = await this.lockChain(
          trx,
          locked.country_code,
          adapter.hashChain.key(settings),
          adapter.hashChain.seed_hash,
        );
        previousHash = chain.last_hash;

        if (icv === null) icv = Number(chain.last_icv) + 1;
      } else if (adapter.usesIcv && icv === null) {
        icv = await this.nextNumber(trx, locked.country_code, 'icv');
      }

      const mapped = await this.mapper.build(
        locked,
        icv,
        { service_charge_label: label },
        trx,
      );
      const built = adapter.buildDocument(
        { ...mapped.neutral, previous_hash: previousHash },
        settings,
        credentials,
      );

      if (chain) {
        if (!built.document_hash) {
          throw new Error(
            'The adapter of a hash chain must return document_hash.',
          );
        }

        await trx('ein_hash_chain')
          .withSchema(APP)
          .where({
            country_code: chain.country_code,
            chain_key: chain.chain_key,
          })
          .update({
            last_icv: Math.max(Number(chain.last_icv), icv ?? 0),
            last_hash: built.document_hash,
            updated_at: new Date(),
          });
      }

      const preQr = (built as BuiltDocument & AdapterQr).qr_payload;
      const preFinal =
        (built as BuiltDocument & AdapterQr).qr_is_final === true;
      const qrPatch: Record<string, unknown> =
        typeof preQr === 'string' && preQr.length > 0
          ? { qr_payload: preQr, qr_is_final: preFinal }
          : {};

      const [updated] = await trx('ein_documents')
        .withSchema(APP)
        .where({ id: locked.id })
        .update({
          request_payload: built.content,
          icv,
          local_number: mapped.neutral.local_number,
          currency_code: mapped.neutral.currency_code,
          net_amount: built.totals.net,
          tax_amount: built.totals.tax,
          total_amount: built.totals.total,
          ref_document_id: mapped.ref_document_id,
          document_hash: built.document_hash ?? null,
          deadline_at: built.deadline_at ?? null,
          ...qrPatch,
          updated_at: new Date(),
        })
        .returning<DocumentRow[]>('*');

      return updated;
    });
  }

  /* the chain row of a hash chain adapter (created with the seed hash), locked for this transaction */
  private async lockChain(
    trx: Knex.Transaction,
    countryCode: string,
    chainKey: string,
    seedHash: string,
  ): Promise<ChainRow> {
    await trx.raw(
      `INSERT INTO ${APP}.ein_hash_chain (country_code, chain_key, last_icv, last_hash)
       VALUES (?, ?, 0, ?)
       ON CONFLICT (country_code, chain_key) DO NOTHING`,
      [countryCode, chainKey, seedHash],
    );

    const row = await trx('ein_hash_chain')
      .withSchema(APP)
      .where({ country_code: countryCode, chain_key: chainKey })
      .forUpdate()
      .select<ChainRow[]>('*')
      .first();

    if (!row) throw new Error('The hash chain row could not be created.');

    return row;
  }

  /* gapless counter: the row is locked until the building transaction ends */
  private async nextNumber(
    trx: Knex.Transaction,
    countryCode: string,
    key: string,
  ): Promise<number> {
    const result = await trx.raw<{ rows: { last_no: string }[] }>(
      `INSERT INTO ${APP}.ein_sequences (country_code, seq_key, last_no)
       VALUES (?, ?, 1)
       ON CONFLICT (country_code, seq_key)
       DO UPDATE SET last_no = ${APP}.ein_sequences.last_no + 1
       RETURNING last_no`,
      [countryCode, key],
    );

    return Number(result.rows[0].last_no);
  }

  /* ----------------------------- outcomes ----------------------------- */

  private excerpt(messages: AdapterMessage[]): string {
    return messages
      .map((m) => `[${m.severity}] ${m.code}: ${m.message}`)
      .join(' | ')
      .slice(0, 2000);
  }

  private async applyResult(
    doc: DocumentRow,
    attemptNo: number,
    result: SubmitResult,
    settings: SettingsRow,
  ): Promise<void> {
    const firstError = result.messages.find((m) => m.severity === 'error');
    const text = this.excerpt(result.messages);
    const now = new Date();
    const stored = JSON.stringify({
      outcome: result.outcome,
      http_status: result.http_status,
      messages: result.messages,
      response: result.raw_response,
    });
    let patch: Record<string, unknown>;
    let finalStatus: DocumentStatus;

    switch (result.outcome) {
      case 'accepted':
        finalStatus = 'accepted';
        patch = {
          status: 'accepted',
          authority_reference:
            result.authority_reference?.slice(0, 200) ?? null,
          /* keep a QR the adapter computed before submission when the answer has none */
          qr_payload: result.qr_payload ?? doc.qr_payload,
          qr_is_final: true,
          response_payload: stored,
          accepted_at: now,
          submitted_at: doc.submitted_at ?? now,
          last_error_code: null,
          last_error_message: null,
          next_attempt_at: null,
        };
        break;
      case 'rejected':
        finalStatus = 'rejected';
        patch = {
          status: 'rejected',
          response_payload: stored,
          submitted_at: doc.submitted_at ?? now,
          last_error_code: firstError?.code ?? ERR.REJECTED,
          last_error_message: text || 'Rejected by the authority.',
          next_attempt_at: null,
        };
        break;
      case 'pending':
        finalStatus = 'submitted';
        patch = {
          status: 'submitted',
          ...(result.qr_payload
            ? {
                qr_payload: result.qr_payload,
                qr_is_final:
                  (result as SubmitResult & AdapterQr).qr_is_final === true,
              }
            : {}),
          response_payload: stored,
          submitted_at: doc.submitted_at ?? now,
          last_error_code: null,
          last_error_message: null,
          next_attempt_at: new Date(now.getTime() + 60 * 1000),
        };
        break;
      case 'transient_error': {
        const autoAttempts = doc.auto_attempts + 1;
        const max = maxAttemptsOf(settings.config);
        /* a document with a reporting deadline keeps trying (every 30 min at most) until it has passed */
        const deadline = doc.deadline_at ? new Date(doc.deadline_at) : null;
        const exhausted =
          autoAttempts >= max &&
          (deadline === null || now.getTime() >= deadline.getTime());
        const policy = await loadRetryPolicy(this.db());
        const delay =
          deadline === null
            ? backoffSeconds(autoAttempts, policy)
            : Math.min(
                backoffSeconds(autoAttempts, policy),
                DEADLINE_RETRY_SECONDS,
              );

        finalStatus = exhausted ? 'failed' : 'pending';
        patch = {
          status: finalStatus,
          auto_attempts: autoAttempts,
          response_payload: stored,
          last_error_code: exhausted
            ? ERR.MAX_ATTEMPTS
            : (firstError?.code ?? ERR.NETWORK),
          last_error_message: exhausted
            ? `Gave up after ${autoAttempts} attempts. Last error: ${text}`
            : text,
          next_attempt_at: exhausted
            ? null
            : new Date(now.getTime() + delay * 1000),
        };
        break;
      }
    }

    await this.db().transaction(async (trx) => {
      await trx('ein_attempts')
        .withSchema(APP)
        .where({ document_id: doc.id, attempt_no: attemptNo })
        .update({
          finished_at: now,
          outcome: result.outcome,
          http_status: result.http_status,
          error_code: firstError?.code ?? null,
          error_message: firstError?.message ?? null,
          response_excerpt: text || null,
        });
      await trx('ein_documents')
        .withSchema(APP)
        .where({ id: doc.id })
        .update({
          ...patch,
          submission_attempts: attemptNo,
          claimed_until: null,
          updated_at: now,
        });
      await this.audit(
        trx,
        doc.id,
        doc.country_code,
        `result_${result.outcome}`,
        null,
        {
          attempt_no: attemptNo,
          status: finalStatus,
          http_status: result.http_status,
        },
      );
    });

    const updated = await this.requireDocument(doc.id);

    await this.syncSource(updated);

    if (becameFinal(doc, updated)) await this.qrFinal(updated);

    if (updated.status === 'accepted') await this.wakeDependents(updated);
  }

  /* an unexpected error while processing: counts as a failed attempt */
  private async recordTransient(
    doc: DocumentRow,
    code: string,
    message: string,
  ): Promise<void> {
    const target = await this.registry.getForBranch(doc.branch_id);
    const fresh = await this.requireDocument(doc.id);

    await this.applyResult(
      fresh,
      fresh.submission_attempts + 1,
      {
        outcome: 'transient_error',
        http_status: null,
        authority_reference: null,
        qr_payload: null,
        messages: [{ code, message, category: 'internal', severity: 'error' }],
        raw_response: null,
      },
      target?.settings ?? {
        country_code: doc.country_code,
        enabled: true,
        environment: 'sandbox',
        credentials_enc: null,
        config: {},
        enabled_at: null,
        updated_at: null,
        updated_by: null,
      },
    ).catch((error: unknown) => {
      this.logger.error(
        `E-invoice ${doc.id} could not record the error: ${String(error)}`,
      );
    });
  }

  /* wait without using an attempt (not enabled, original not accepted yet ...) */
  private async defer(
    doc: DocumentRow,
    code: string,
    message: string,
    delaySeconds: number,
  ): Promise<void> {
    await this.db()('ein_documents')
      .withSchema(APP)
      .where({ id: doc.id })
      .update({
        last_error_code: code,
        last_error_message: message.slice(0, 2000),
        next_attempt_at: new Date(Date.now() + delaySeconds * 1000),
        claimed_until: null,
        updated_at: new Date(),
      });
  }

  /* a permanent local problem (validation): the operator fixes it and resubmits */
  private async fail(
    doc: DocumentRow,
    code: string,
    message: string,
    details: unknown,
  ): Promise<void> {
    await this.db().transaction(async (trx) => {
      await trx('ein_documents')
        .withSchema(APP)
        .where({ id: doc.id })
        .update({
          status: 'failed',
          last_error_code: code,
          last_error_message: message.slice(0, 2000),
          response_payload: JSON.stringify({ validation: details }),
          next_attempt_at: null,
          claimed_until: null,
          updated_at: new Date(),
        });
      await this.audit(trx, doc.id, doc.country_code, 'build_failed', null, {
        code,
        message,
      });
    });
    await this.syncSource(await this.requireDocument(doc.id));
  }

  /* keep the SAL e_invoice columns in step (best effort) */
  private async syncSource(doc: DocumentRow): Promise<void> {
    const table =
      doc.source_type === 'sal_invoice'
        ? 'sal_invoices'
        : doc.source_type === 'sal_credit_note'
          ? 'sal_credit_notes'
          : null;

    if (!table) return;

    try {
      await this.db()(table)
        .withSchema(APP)
        .where({ id: doc.source_id })
        .update({
          e_invoice_id:
            doc.status === 'accepted'
              ? (doc.authority_reference ?? doc.uuid).slice(0, 100)
              : null,
          e_invoice_status: SAL_STATUS[doc.status],
        });
    } catch (error) {
      this.logger.warn(
        `SAL e-invoice status of ${doc.source_id} was not updated: ${String(error)}`,
      );
    }
  }

  async audit(
    db: Db,
    documentId: string | null,
    countryCode: string | null,
    action: string,
    userId: string | null,
    details: Record<string, unknown>,
  ): Promise<void> {
    await db('ein_audit')
      .withSchema(APP)
      .insert({
        document_id: documentId,
        country_code: countryCode,
        action,
        actor_user_id: userId,
        details: JSON.stringify(details),
      });
  }

  /* ------------------------------- jobs ------------------------------- */

  async processDue(limit: number): Promise<number> {
    const due = await this.db()('ein_documents')
      .withSchema(APP)
      .where({ status: 'pending' })
      .where('next_attempt_at', '<=', this.db().fn.now())
      .where((builder) => {
        void builder
          .whereNull('claimed_until')
          .orWhere('claimed_until', '<', this.db().fn.now());
      })
      .orderBy('next_attempt_at')
      .limit(limit)
      .select<{ id: string }[]>('id');

    for (const row of due) await this.process(row.id);

    return due.length;
  }

  async pollDue(limit: number): Promise<number> {
    const due = await this.db()('ein_documents')
      .withSchema(APP)
      .where({ status: 'submitted' })
      .where('next_attempt_at', '<=', this.db().fn.now())
      .orderBy('next_attempt_at')
      .limit(limit)
      .select<{ id: string }[]>('id');

    for (const row of due) await this.poll(row.id);

    return due.length;
  }

  /*
   * Safety net for a crash between the sale commit and the hook: sales of an
   * enabled country (made after it was enabled, older than 3 minutes) that
   * have no e-invoice document get one.
   */
  async sweepMissing(): Promise<number> {
    const enabled = await this.db()('ein_country_settings')
      .withSchema(APP)
      .where({ enabled: true })
      .whereNotNull('enabled_at')
      .select<{ country_code: string; enabled_at: Date }[]>(
        'country_code',
        'enabled_at',
      );
    const cutoff = new Date(Date.now() - SWEEP_GRACE_MINUTES * 60 * 1000);
    let queued = 0;

    for (const country of enabled) {
      const adapter = this.registry.get(country.country_code);

      if (!adapter?.implemented) continue;

      for (const spec of SWEEPS) {
        const found = await this.db().raw<{ rows: { id: string }[] }>(
          `SELECT i.id FROM ${APP}.${spec.table} i
             JOIN ${APP}.branches b ON b.id = i.branch_id
            WHERE b.country_code = ?
              AND ${spec.time} >= ? AND ${spec.time} < ?
              ${spec.condition}
              AND NOT EXISTS (
                SELECT 1 FROM ${APP}.ein_documents d
                 WHERE d.source_type = '${spec.type}' AND d.source_id = i.id)
            ORDER BY ${spec.time}
            LIMIT ${String(SWEEP_BATCH)}`,
          [country.country_code, country.enabled_at, cutoff],
        );

        for (const row of found.rows) {
          const result = await this.enqueueForSource(spec.type, row.id);

          if (result.queued) queued += 1;
        }
      }
    }

    return queued;
  }
}
