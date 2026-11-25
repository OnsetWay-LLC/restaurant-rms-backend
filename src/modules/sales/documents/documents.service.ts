import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { SalAuditService } from '../common/sal-audit.service';
import { conflict, notFound, unprocessable } from '../common/sal-errors';
import { SalIdempotencyService } from '../common/sal-idempotency.service';
import { dec, isRealDate, s4, todayYmd } from '../common/sal-money';
import { SalNumbersService } from '../common/sal-numbers.service';
import { pageOf } from '../common/sal-paging';
import type { PageResult } from '../common/sal-paging';
import { SalPermsService } from '../common/sal-perms.service';
import { SalSettingsService } from '../common/sal-settings.service';
import { SalCreditService } from '../customers/credit.service';
import { SalInvoicesService } from '../invoices/invoices.service';
import type { InvoiceView, PreparedLine } from '../invoices/invoices.types';
import { APP, PERM, SERIES } from '../sales.constants';
import type { DocumentType } from '../sales.constants';

import type {
  CancelDocumentDto,
  CreateDocumentDto,
  FromDocumentDto,
  InvoiceFromDocumentDto,
  ListDocumentsQueryDto,
  UpdateDocumentDto,
} from './documents.dto';

export interface DocumentRow {
  id: string;
  doc_type: DocumentType;
  branch_id: string;
  doc_no: string;
  customer_id: string;
  status: string;
  doc_date: string;
  valid_until: string | null;
  delivery_date: string | null;
  delivery_address: Record<string, unknown> | null;
  currency_code: string;
  /* P2: the tax channel the totals were computed with (null on documents created before it was stored) */
  tax_channel: string | null;
  subtotal_amount: string;
  service_charge_amount: string;
  tax_amount: string;
  total_amount: string;
  po_reference: string | null;
  notes: string | null;
  source_document_id: string | null;
  invoice_id: string | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface DocumentLineRow {
  id: string;
  document_id: string;
  line_no: number;
  item_id: string | null;
  description: string | null;
  qty: string;
  unit_price: string;
  discount_amount: string;
  line_subtotal: string;
  line_service_amount: string;
  line_tax_amount: string;
  line_total: string;
  tax_group_code: string | null;
  source_line_id: string | null;
  delivered_qty: string;
  invoiced_qty: string;
}

export interface DocumentView extends DocumentRow {
  customer: { id: string; customer_no: string; name: string };
  lines: DocumentLineRow[];
  invoices: { id: string; invoice_no: string; status: string }[];
  children: { id: string; doc_type: string; doc_no: string; status: string }[];
  warnings: string[];
}

export interface QtyPick {
  line: DocumentLineRow;
  qty: string;
}

/*
 * Quotes, sales orders and delivery notes. They carry prices and tax
 * (previewed through TaxEngineService) but post nothing and move no stock;
 * the invoice created from them is what books the sale. Progress
 * (delivered_qty / invoiced_qty) is derived, never typed in.
 */
@Injectable()
export class DocumentsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly numbers: SalNumbersService,
    private readonly audit: SalAuditService,
    private readonly idem: SalIdempotencyService,
    private readonly credit: SalCreditService,
    private readonly invoices: SalInvoicesService,
    private readonly settings: SalSettingsService,
    private readonly perms: SalPermsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ reads --------------------------- */

  async get(id: string, scope: DataScope | null): Promise<DocumentView> {
    const row = await this.require(this.db(), id);

    if (scope) assertBranchInScope(scope, row.branch_id);

    return this.view(row, []);
  }

  async list(
    query: ListDocumentsQueryDto,
    scope: DataScope,
  ): Promise<PageResult<DocumentRow & { customer_name: string }>> {
    const { page, limit } = pageOf(query);
    const base = this.db()('sal_documents as d')
      .withSchema(APP)
      .join('sal_customers as c', 'c.id', 'd.customer_id');

    applyBranchScope(base, 'd.branch_id', scope);

    if (query.doc_type) base.where('d.doc_type', query.doc_type);
    if (query.customer_id) base.where('d.customer_id', query.customer_id);
    if (query.branch_id) base.where('d.branch_id', query.branch_id);
    if (query.status) base.where('d.status', query.status);
    if (query.from) base.where('d.doc_date', '>=', query.from);
    if (query.to) base.where('d.doc_date', '<=', query.to);
    if (query.q) {
      base.whereRaw('lower(d.doc_no) LIKE ?', [`%${query.q.toLowerCase()}%`]);
    }

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('d.id as count');
    const items = await base
      .clone()
      .select<(DocumentRow & { customer_name: string })[]>(
        'd.*',
        'c.legal_name_ar as customer_name',
      )
      .orderBy([
        { column: 'd.doc_date', order: 'desc' },
        { column: 'd.doc_no', order: 'desc' },
      ])
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* ------------------------------ create -------------------------- */

  async create(
    dto: CreateDocumentDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<DocumentView> {
    assertBranchInScope(scope, dto.branch_id);

    const date = dto.doc_date ?? todayYmd();

    this.assertDates(date, dto.valid_until, dto.delivery_date);

    if (dto.doc_type === 'quote' && !dto.valid_until) {
      throw unprocessable(
        'SAL_QUOTE_VALIDITY_REQUIRED',
        'A quote needs a valid_until date.',
      );
    }

    const customer = await this.credit.requireCustomer(
      this.db(),
      dto.customer_id,
    );

    if (dto.doc_type === 'order') this.credit.assertStatusAllowsSale(customer);

    const branch = await this.branchOf(this.db(), dto.branch_id);
    const priced = await this.price(
      customer.id,
      branch.id,
      date,
      dto.lines,
      dto.tax_channel,
      user.claims.sub,
    );
    const id = await this.db().transaction(async (trx) => {
      const no = await this.nextNo(trx, dto.doc_type, branch.id, date);
      const [doc] = await trx('sal_documents')
        .withSchema(APP)
        .insert({
          doc_type: dto.doc_type,
          branch_id: branch.id,
          doc_no: no,
          customer_id: customer.id,
          doc_date: date,
          valid_until: dto.valid_until ?? null,
          delivery_date: dto.delivery_date ?? null,
          delivery_address: dto.delivery_address
            ? JSON.stringify(dto.delivery_address)
            : null,
          currency_code: branch.currency_code,
          po_reference: dto.po_reference ?? null,
          notes: dto.notes ?? null,
          ...priced.header,
          created_by: user.claims.sub,
        })
        .returning<DocumentRow[]>('*');

      await this.insertLines(trx, doc.id, priced.lines, priced.byNo, null);
      await this.audit.record(
        {
          customerId: customer.id,
          entityType: 'sal_document',
          entityId: doc.id,
          eventType: `${dto.doc_type}_created`,
          after: { doc_no: no, total: priced.header.total_amount },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return doc.id;
    });

    return this.view(await this.require(this.db(), id), priced.warnings);
  }

  async update(
    id: string,
    dto: UpdateDocumentDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<DocumentView> {
    const current = await this.require(this.db(), id);

    assertBranchInScope(scope, current.branch_id);

    if (current.status !== 'draft') {
      throw conflict(
        'SAL_DOCUMENT_NOT_EDITABLE',
        `Only a draft can be edited; this one is ${current.status}.`,
        { status: current.status },
      );
    }

    if (current.doc_type === 'delivery_note') {
      throw conflict(
        'SAL_DOCUMENT_NOT_EDITABLE',
        'A delivery note cannot be edited.',
      );
    }

    const date = dto.doc_date ?? current.doc_date;

    this.assertDates(
      date,
      dto.valid_until ?? current.valid_until ?? undefined,
      dto.delivery_date,
    );

    let warnings: string[] = [];

    await (async () => {
      const patch: Record<string, unknown> = {
        doc_date: date,
        valid_until: dto.valid_until ?? current.valid_until,
        delivery_date: dto.delivery_date ?? current.delivery_date,
        po_reference: dto.po_reference ?? current.po_reference,
        notes: dto.notes ?? current.notes,
        updated_at: this.db().fn.now(),
        updated_by: user.claims.sub,
      };

      if (dto.delivery_address)
        patch.delivery_address = JSON.stringify(dto.delivery_address);

      if (dto.lines) {
        const priced = await this.price(
          current.customer_id,
          current.branch_id,
          date,
          dto.lines,
          dto.tax_channel ?? current.tax_channel ?? undefined,
          user.claims.sub,
        );

        warnings = priced.warnings;
        await this.db().transaction(async (trx) => {
          await trx('sal_documents').withSchema(APP).where({ id }).forUpdate();
          await trx('sal_document_lines')
            .withSchema(APP)
            .where({ document_id: id })
            .delete();
          await this.insertLines(trx, id, priced.lines, priced.byNo, null);
          await trx('sal_documents')
            .withSchema(APP)
            .where({ id })
            .update({ ...patch, ...priced.header });
          await this.audit.record(
            {
              customerId: current.customer_id,
              entityType: 'sal_document',
              entityId: id,
              eventType: 'document_updated',
              before: { total: current.total_amount },
              after: { total: priced.header.total_amount },
              actorUserId: user.claims.sub,
            },
            trx,
          );
        });
      } else {
        await this.db()('sal_documents')
          .withSchema(APP)
          .where({ id })
          .update(patch);
      }
    })();

    return this.view(await this.require(this.db(), id), warnings);
  }

  /* --------------------------- state changes ---------------------- */

  async send(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<DocumentView> {
    return this.move(id, user, scope, {
      types: ['quote'],
      from: ['draft'],
      to: 'sent',
      event: 'quote_sent',
    });
  }

  async accept(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<DocumentView> {
    return this.move(id, user, scope, {
      types: ['quote'],
      from: ['sent'],
      to: 'accepted',
      event: 'quote_accepted',
      expiryGuard: true,
    });
  }

  async reject(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<DocumentView> {
    return this.move(id, user, scope, {
      types: ['quote'],
      from: ['sent'],
      to: 'rejected',
      event: 'quote_rejected',
    });
  }

  async confirm(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<DocumentView> {
    const doc = await this.require(this.db(), id);

    assertBranchInScope(scope, doc.branch_id);

    if (doc.doc_type === 'order') {
      this.credit.assertStatusAllowsSale(
        await this.credit.requireCustomer(this.db(), doc.customer_id),
      );
    }

    return this.move(id, user, scope, {
      types: ['order'],
      from: ['draft'],
      to: 'confirmed',
      event: 'order_confirmed',
    });
  }

  async cancel(
    id: string,
    dto: CancelDocumentDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<DocumentView> {
    await this.db().transaction(async (trx) => {
      const doc = await this.lock(trx, id);

      assertBranchInScope(scope, doc.branch_id);

      const allowed: Record<DocumentType, string[]> = {
        quote: ['draft', 'sent', 'accepted'],
        order: ['draft', 'confirmed'],
        delivery_note: ['issued'],
      };

      if (!allowed[doc.doc_type].includes(doc.status)) {
        throw conflict(
          'SAL_DOCUMENT_STATUS_INVALID',
          `A ${doc.status} ${doc.doc_type} cannot be cancelled.`,
          { status: doc.status },
        );
      }

      if (doc.doc_type !== 'quote') {
        const billed = await trx('sal_document_lines')
          .withSchema(APP)
          .where({ document_id: id })
          .andWhere('invoiced_qty', '>', 0)
          .select<{ id: string }[]>('id')
          .first();

        if (billed) {
          throw conflict(
            'SAL_DOCUMENT_ALREADY_INVOICED',
            'An invoiced document cannot be cancelled.',
          );
        }
      }

      if (doc.doc_type === 'order') {
        const delivered = await trx('sal_document_lines')
          .withSchema(APP)
          .where({ document_id: id })
          .andWhere('delivered_qty', '>', 0)
          .select<{ id: string }[]>('id')
          .first();

        if (delivered) {
          throw conflict(
            'SAL_DOCUMENT_ALREADY_DELIVERED',
            'Cancel the delivery notes of this order first.',
          );
        }
      }

      if (doc.doc_type === 'delivery_note')
        await this.giveBackDelivery(trx, id);

      await trx('sal_documents').withSchema(APP).where({ id }).update({
        status: 'cancelled',
        updated_at: trx.fn.now(),
        updated_by: user.claims.sub,
      });
      await this.audit.record(
        {
          customerId: doc.customer_id,
          entityType: 'sal_document',
          entityId: id,
          eventType: 'document_cancelled',
          after: { reason: dto.reason ?? null },
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    return this.get(id, null);
  }

  /* ------------------------- conversions -------------------------- */

  /* accepted quote -> confirmed order (the prices are copied, not re-priced) */
  async quoteToOrder(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<DocumentView> {
    const newId = await this.db().transaction(async (trx) => {
      const quote = await this.lock(trx, id);

      assertBranchInScope(scope, quote.branch_id);

      if (quote.doc_type !== 'quote') {
        throw conflict(
          'SAL_DOCUMENT_TYPE_INVALID',
          'Only a quote can be converted to an order.',
        );
      }

      if (quote.status !== 'accepted') {
        throw conflict(
          'SAL_QUOTE_NOT_ACCEPTED',
          'Only an accepted quote can become an order.',
          {
            status: quote.status,
          },
        );
      }

      if (quote.valid_until && quote.valid_until < todayYmd()) {
        throw unprocessable('SAL_QUOTE_EXPIRED', 'The quote has expired.');
      }

      const customer = await this.credit.requireCustomer(
        trx,
        quote.customer_id,
      );

      this.credit.assertStatusAllowsSale(customer);

      const no = await this.nextNo(trx, 'order', quote.branch_id, todayYmd());
      const [order] = await trx('sal_documents')
        .withSchema(APP)
        .insert({
          doc_type: 'order',
          branch_id: quote.branch_id,
          doc_no: no,
          customer_id: quote.customer_id,
          status: 'confirmed',
          doc_date: todayYmd(),
          delivery_date: quote.delivery_date,
          delivery_address: quote.delivery_address
            ? JSON.stringify(quote.delivery_address)
            : null,
          currency_code: quote.currency_code,
          tax_channel: quote.tax_channel,
          subtotal_amount: quote.subtotal_amount,
          service_charge_amount: quote.service_charge_amount,
          tax_amount: quote.tax_amount,
          total_amount: quote.total_amount,
          po_reference: quote.po_reference,
          notes: quote.notes,
          source_document_id: quote.id,
          created_by: user.claims.sub,
        })
        .returning<DocumentRow[]>('*');
      const lines = await this.linesOf(trx, id);

      await this.copyLines(trx, order.id, lines);
      await trx('sal_documents').withSchema(APP).where({ id }).update({
        status: 'converted',
        updated_at: trx.fn.now(),
        updated_by: user.claims.sub,
      });
      await this.audit.record(
        {
          customerId: quote.customer_id,
          entityType: 'sal_document',
          entityId: id,
          eventType: 'quote_converted',
          after: { order_no: no },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return order.id;
    });

    return this.get(newId, null);
  }

  /* confirmed order -> delivery note (all that is left, or chosen quantities) */
  async orderToDeliveryNote(
    id: string,
    dto: FromDocumentDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<DocumentView> {
    const newId = await this.db().transaction(async (trx) => {
      const order = await this.lock(trx, id);

      assertBranchInScope(scope, order.branch_id);

      if (order.doc_type !== 'order') {
        throw conflict(
          'SAL_DOCUMENT_TYPE_INVALID',
          'A delivery note is created from an order.',
        );
      }

      if (!['confirmed', 'partially_delivered'].includes(order.status)) {
        throw conflict(
          'SAL_ORDER_NOT_DELIVERABLE',
          `A ${order.status} order cannot be delivered.`,
          {
            status: order.status,
          },
        );
      }

      const picks = await this.pick(
        trx,
        id,
        dto,
        (l) => dec(l.qty).minus(l.delivered_qty),
        'SAL_DELIVERY_EXCEEDS_ORDER',
        'The delivered quantity is more than what is left on the order.',
      );
      const date = dto.doc_date ?? todayYmd();

      if (!isRealDate(date))
        throw unprocessable('INVALID_DATE', 'doc_date must be a real date.');

      const no = await this.nextNo(trx, 'delivery_note', order.branch_id, date);
      const [dn] = await trx('sal_documents')
        .withSchema(APP)
        .insert({
          doc_type: 'delivery_note',
          branch_id: order.branch_id,
          doc_no: no,
          customer_id: order.customer_id,
          status: 'issued',
          doc_date: date,
          delivery_date: order.delivery_date,
          delivery_address: order.delivery_address
            ? JSON.stringify(order.delivery_address)
            : null,
          currency_code: order.currency_code,
          tax_channel: order.tax_channel,
          po_reference: order.po_reference,
          notes: dto.notes ?? null,
          source_document_id: order.id,
          created_by: user.claims.sub,
        })
        .returning<DocumentRow[]>('*');
      let sub = dec(0);
      let svc = dec(0);
      let tax = dec(0);
      let total = dec(0);
      let n = 0;

      for (const p of picks) {
        const ratio = dec(p.qty).div(p.line.qty);
        const part = (v: string): string =>
          dec(v).mul(ratio).toDecimalPlaces(4).toFixed(4);

        n += 1;
        sub = sub.plus(part(p.line.line_subtotal));
        svc = svc.plus(part(p.line.line_service_amount));
        tax = tax.plus(part(p.line.line_tax_amount));
        total = total.plus(part(p.line.line_total));
        await trx('sal_document_lines')
          .withSchema(APP)
          .insert({
            document_id: dn.id,
            line_no: n,
            item_id: p.line.item_id,
            description: p.line.description,
            qty: p.qty,
            unit_price: p.line.unit_price,
            discount_amount: part(p.line.discount_amount),
            line_subtotal: part(p.line.line_subtotal),
            line_service_amount: part(p.line.line_service_amount),
            line_tax_amount: part(p.line.line_tax_amount),
            line_total: part(p.line.line_total),
            tax_group_code: p.line.tax_group_code,
            source_line_id: p.line.id,
          });
        await trx('sal_document_lines')
          .withSchema(APP)
          .where({ id: p.line.id })
          .increment('delivered_qty', Number(p.qty));
      }

      await trx('sal_documents')
        .withSchema(APP)
        .where({ id: dn.id })
        .update({
          subtotal_amount: s4(sub),
          service_charge_amount: s4(svc),
          tax_amount: s4(tax),
          total_amount: s4(total),
        });
      await this.refreshOrderStatus(trx, id);
      await this.audit.record(
        {
          customerId: order.customer_id,
          entityType: 'sal_document',
          entityId: dn.id,
          eventType: 'delivery_note_issued',
          after: { doc_no: no, order: order.doc_no },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return dn.id;
    });

    return this.get(newId, null);
  }

  /*
   * Order or delivery note -> draft invoice. The invoice goes through the
   * normal credit check and tax computation; the invoiced quantity is then
   * derived from the invoices that exist, so a retry cannot double-count.
   */
  async createInvoice(
    id: string,
    dto: InvoiceFromDocumentDto,
    key: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<InvoiceView> {
    return this.idem.run(
      key,
      'sal.document.invoice',
      user.claims.sub,
      { id, dto },
      async () => {
        const doc = await this.require(this.db(), id);

        assertBranchInScope(scope, doc.branch_id);

        if (doc.doc_type === 'quote') {
          throw conflict(
            'SAL_DOCUMENT_TYPE_INVALID',
            'Convert the quote to an order first.',
          );
        }

        const okStatus =
          doc.doc_type === 'order'
            ? ['confirmed', 'partially_delivered', 'delivered']
            : ['issued'];

        if (!okStatus.includes(doc.status)) {
          throw conflict(
            'SAL_DOCUMENT_STATUS_INVALID',
            `A ${doc.status} document cannot be invoiced.`,
            {
              status: doc.status,
            },
          );
        }

        const picks = await this.pick(
          this.db(),
          id,
          dto,
          (l) => dec(l.qty).minus(l.invoiced_qty),
          'SAL_INVOICE_EXCEEDS_DOCUMENT',
          'The invoiced quantity is more than what is left on the document.',
        );
        const canOverride = this.perms.can(
          user,
          PERM.creditOverride,
          doc.branch_id,
        );
        const invoice = await this.invoices.createDraft(
          {
            customerId: doc.customer_id,
            branchId: doc.branch_id,
            currencyCode: doc.currency_code,
            revenueKey: dto.revenue_key,
            poReference: doc.po_reference ?? undefined,
            notes: dto.notes ?? `From ${doc.doc_no}`,
            clientGeneratedId: `doc-${createHash('sha256').update(`${id}|${key}`).digest('hex').slice(0, 40)}`,
            sourceDocumentId: id,
            taxChannel: doc.tax_channel ?? undefined,
            lines: picks.map((p) => {
              const ratio = dec(p.qty).div(p.line.qty);

              return {
                item_id: p.line.item_id ?? undefined,
                description: p.line.description ?? undefined,
                qty: p.qty,
                unit_price: p.line.unit_price,
                discount_amount: dec(p.line.discount_amount)
                  .mul(ratio)
                  .toDecimalPlaces(4)
                  .toFixed(4),
                tax_group_code: p.line.tax_group_code ?? undefined,
                source_document_line_id: p.line.id,
              };
            }),
            creditOverride:
              dto.credit_override_reason && canOverride
                ? {
                    userId: user.claims.sub,
                    reason: dto.credit_override_reason,
                  }
                : undefined,
            overrideDenied: !!dto.credit_override_reason && !canOverride,
          },
          user.claims.sub,
        );

        await this.db().transaction(async (trx) => {
          const root =
            doc.doc_type === 'order' ? doc.id : doc.source_document_id;

          await this.syncInvoiced(trx, doc.id);

          if (root && root !== doc.id) await this.syncInvoiced(trx, root);

          await trx('sal_documents')
            .withSchema(APP)
            .where({ id: doc.id })
            .update({ invoice_id: invoice.id });
          await this.audit.record(
            {
              customerId: doc.customer_id,
              entityType: 'sal_document',
              entityId: doc.id,
              eventType: 'document_invoiced',
              after: { invoice_no: invoice.invoice_no },
              actorUserId: user.claims.sub,
            },
            trx,
          );
        });

        return this.invoices.get(invoice.id, null);
      },
    );
  }

  /* quotes past valid_until (daily job) */
  async expireQuotes(): Promise<number> {
    const rows = await this.db()('sal_documents')
      .withSchema(APP)
      .where({ doc_type: 'quote' })
      .whereIn('status', ['draft', 'sent'])
      .andWhere('valid_until', '<', todayYmd())
      .update({ status: 'expired', updated_at: this.db().fn.now() })
      .returning<{ id: string }[]>('id');

    return rows.length;
  }

  /* ----------------------------- helpers -------------------------- */

  private async move(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    rule: {
      types: DocumentType[];
      from: string[];
      to: string;
      event: string;
      expiryGuard?: boolean;
    },
  ): Promise<DocumentView> {
    await this.db().transaction(async (trx) => {
      const doc = await this.lock(trx, id);

      assertBranchInScope(scope, doc.branch_id);

      if (!rule.types.includes(doc.doc_type)) {
        throw conflict(
          'SAL_DOCUMENT_TYPE_INVALID',
          `This action does not apply to a ${doc.doc_type}.`,
        );
      }

      if (!rule.from.includes(doc.status)) {
        throw conflict(
          'SAL_DOCUMENT_STATUS_INVALID',
          `A ${doc.status} ${doc.doc_type} cannot move to ${rule.to}.`,
          { status: doc.status },
        );
      }

      if (rule.expiryGuard && doc.valid_until && doc.valid_until < todayYmd()) {
        throw unprocessable('SAL_QUOTE_EXPIRED', 'The quote has expired.');
      }

      await trx('sal_documents').withSchema(APP).where({ id }).update({
        status: rule.to,
        updated_at: trx.fn.now(),
        updated_by: user.claims.sub,
      });
      await this.audit.record(
        {
          customerId: doc.customer_id,
          entityType: 'sal_document',
          entityId: id,
          eventType: rule.event,
          before: { status: doc.status },
          after: { status: rule.to },
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    return this.get(id, null);
  }

  private async price(
    customerId: string,
    branchId: string,
    date: string,
    lines: Parameters<SalInvoicesService['prepareLines']>[2],
    taxChannel: string | undefined,
    userId: string,
  ): Promise<{
    lines: PreparedLine[];
    byNo: Map<number, ComputedLite>;
    header: Record<string, string>;
    warnings: string[];
  }> {
    const settings = await this.settings.get();
    const prepared = await this.invoices.prepareLines(
      this.db(),
      customerId,
      lines,
      date,
    );
    const computed = await this.invoices.computeTax({
      branchId,
      channel: taxChannel ?? settings.tax_channel,
      date,
      lines: prepared.lines,
      exemptionId: null,
      preview: true,
      documentId: null,
      actor: userId,
    });
    const totals = this.invoices.totalsOf(computed);
    const channel = taxChannel ?? settings.tax_channel;

    return {
      lines: prepared.lines,
      byNo: new Map(
        computed.lines.map((c): [number, ComputedLite] => [
          c.line_no,
          {
            net: c.net_amount,
            service: c.service_charge_amount,
            tax: c.sales_tax_amount,
            total: c.line_total,
            group: c.tax_group_code,
          },
        ]),
      ),
      header: {
        tax_channel: channel,
        subtotal_amount: s4(totals.subtotal),
        service_charge_amount: s4(totals.service),
        tax_amount: s4(totals.tax),
        total_amount: s4(totals.total),
      },
      warnings: prepared.warnings,
    };
  }

  private async insertLines(
    trx: Knex.Transaction,
    documentId: string,
    lines: PreparedLine[],
    byNo: Map<number, ComputedLite>,
    sourceOf: Map<number, string> | null,
  ): Promise<void> {
    await trx('sal_document_lines')
      .withSchema(APP)
      .insert(
        lines.map((line) => {
          const c = byNo.get(line.line_no);

          return {
            document_id: documentId,
            line_no: line.line_no,
            item_id: line.item_id,
            description: line.description,
            qty: line.qty,
            unit_price: line.unit_price,
            discount_amount: line.discount_amount,
            line_subtotal: s4(c?.net ?? 0),
            line_service_amount: s4(c?.service ?? 0),
            line_tax_amount: s4(c?.tax ?? 0),
            line_total: s4(c?.total ?? 0),
            tax_group_code: c?.group ?? line.tax_group_code,
            source_line_id: sourceOf?.get(line.line_no) ?? null,
          };
        }),
      );
  }

  private async copyLines(
    trx: Knex.Transaction,
    documentId: string,
    lines: DocumentLineRow[],
  ): Promise<void> {
    await trx('sal_document_lines')
      .withSchema(APP)
      .insert(
        lines.map((l) => ({
          document_id: documentId,
          line_no: l.line_no,
          item_id: l.item_id,
          description: l.description,
          qty: l.qty,
          unit_price: l.unit_price,
          discount_amount: l.discount_amount,
          line_subtotal: l.line_subtotal,
          line_service_amount: l.line_service_amount,
          line_tax_amount: l.line_tax_amount,
          line_total: l.line_total,
          tax_group_code: l.tax_group_code,
          source_line_id: l.id,
        })),
      );
  }

  /* the lines to convert: all that is left, or the quantities asked for */
  private async pick(
    db: Knex | Knex.Transaction,
    documentId: string,
    dto: FromDocumentDto,
    left: (line: DocumentLineRow) => ReturnType<typeof dec>,
    code: string,
    message: string,
  ): Promise<QtyPick[]> {
    const lines = await db('sal_document_lines')
      .withSchema(APP)
      .where({ document_id: documentId })
      .orderBy('line_no', 'asc')
      .select<DocumentLineRow[]>('*');
    const picks: QtyPick[] = [];

    if (!dto.lines) {
      for (const line of lines) {
        const rest = left(line);

        if (rest.gt(0)) picks.push({ line, qty: s4(rest) });
      }
    } else {
      const byId = new Map(lines.map((l) => [l.id, l]));
      const seen = new Set<string>();

      for (const item of dto.lines) {
        const line = byId.get(item.source_line_id);

        if (!line) {
          throw unprocessable(
            'SAL_LINE_NOT_ON_DOCUMENT',
            'A line does not belong to this document.',
            {
              source_line_id: item.source_line_id,
            },
          );
        }

        if (seen.has(line.id)) {
          throw unprocessable('SAL_LINE_DUPLICATE', 'A line appears twice.');
        }

        seen.add(line.id);

        if (dec(item.qty).gt(left(line))) {
          throw unprocessable(code, message, {
            source_line_id: line.id,
            available_qty: s4(left(line)),
          });
        }

        picks.push({ line, qty: s4(item.qty) });
      }
    }

    if (picks.length === 0) {
      throw unprocessable(
        'SAL_NOTHING_LEFT',
        'Nothing is left on this document.',
      );
    }

    return picks;
  }

  /* undo the delivered quantities of a cancelled delivery note */
  private async giveBackDelivery(
    trx: Knex.Transaction,
    dnId: string,
  ): Promise<void> {
    const dn = await this.linesOf(trx, dnId);
    const dnDoc = await this.lock(trx, dnId);

    for (const l of dn) {
      if (l.source_line_id) {
        await trx('sal_document_lines')
          .withSchema(APP)
          .where({ id: l.source_line_id })
          .decrement('delivered_qty', Number(l.qty));
      }
    }

    if (dnDoc.source_document_id)
      await this.refreshOrderStatus(trx, dnDoc.source_document_id);
  }

  private async refreshOrderStatus(
    trx: Knex.Transaction,
    orderId: string,
  ): Promise<void> {
    const lines = await this.linesOf(trx, orderId);
    const order = await this.lock(trx, orderId);

    if (['cancelled', 'draft', 'invoiced'].includes(order.status)) return;

    const all = lines.every((l) => dec(l.delivered_qty).gte(l.qty));
    const started = lines.some((l) => dec(l.delivered_qty).gt(0));
    const next = all
      ? 'delivered'
      : started
        ? 'partially_delivered'
        : 'confirmed';

    if (next !== order.status) {
      await trx('sal_documents')
        .withSchema(APP)
        .where({ id: orderId })
        .update({ status: next });
    }
  }

  /*
   * invoiced_qty = quantity on invoices that are not cancelled/reversed,
   * through the line itself or through the delivery-note lines made from it.
   */
  private async syncInvoiced(
    trx: Knex.Transaction,
    documentId: string,
  ): Promise<void> {
    await trx.raw(
      `
      UPDATE ${APP}.sal_document_lines dl
         SET invoiced_qty = COALESCE((
           SELECT SUM(il.qty)
             FROM ${APP}.sal_invoice_lines il
             JOIN ${APP}.sal_invoices i ON i.id = il.invoice_id
            WHERE i.status NOT IN ('cancelled','reversed')
              AND (il.source_document_line_id = dl.id
                   OR il.source_document_line_id IN (
                        SELECT x.id FROM ${APP}.sal_document_lines x WHERE x.source_line_id = dl.id))
         ), 0)
       WHERE dl.document_id = ?
      `,
      [documentId],
    );

    const doc = await this.lock(trx, documentId);
    const lines = await this.linesOf(trx, documentId);
    const done =
      lines.length > 0 && lines.every((l) => dec(l.invoiced_qty).gte(l.qty));

    if (
      done &&
      ['confirmed', 'partially_delivered', 'delivered', 'issued'].includes(
        doc.status,
      )
    ) {
      await trx('sal_documents')
        .withSchema(APP)
        .where({ id: documentId })
        .update({ status: 'invoiced' });
    }
  }

  private assertDates(
    date: string,
    validUntil?: string,
    delivery?: string,
  ): void {
    for (const v of [date, validUntil, delivery]) {
      if (v !== undefined && !isRealDate(v)) {
        throw unprocessable('INVALID_DATE', 'A date is not a real date.');
      }
    }

    if (validUntil && validUntil < date) {
      throw unprocessable(
        'SAL_QUOTE_VALIDITY_INVALID',
        'valid_until cannot be before the document date.',
      );
    }
  }

  private async nextNo(
    trx: Knex.Transaction,
    type: DocumentType,
    branchId: string,
    date: string,
  ): Promise<string> {
    const series =
      type === 'quote'
        ? SERIES.quote
        : type === 'order'
          ? SERIES.order
          : SERIES.delivery_note;

    return this.numbers.next(trx, {
      series: series.code,
      prefix: series.prefix,
      frequency: 'yearly',
      branchId,
      date,
    });
  }

  private async branchOf(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<{ id: string; currency_code: string }> {
    const branch = await db('branches')
      .withSchema(APP)
      .where({ id })
      .select<{ id: string; currency_code: string }[]>('id', 'currency_code')
      .first();

    if (!branch) throw notFound('BRANCH_NOT_FOUND', 'Branch was not found.');

    return branch;
  }

  async require(db: Knex | Knex.Transaction, id: string): Promise<DocumentRow> {
    const row = await db('sal_documents')
      .withSchema(APP)
      .where({ id })
      .select<DocumentRow[]>('*')
      .first();

    if (!row)
      throw notFound('SAL_DOCUMENT_NOT_FOUND', 'Document was not found.');

    return row;
  }

  private async lock(trx: Knex.Transaction, id: string): Promise<DocumentRow> {
    const row = await trx('sal_documents')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<DocumentRow[]>('*')
      .first();

    if (!row)
      throw notFound('SAL_DOCUMENT_NOT_FOUND', 'Document was not found.');

    return row;
  }

  private linesOf(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<DocumentLineRow[]> {
    return db('sal_document_lines')
      .withSchema(APP)
      .where({ document_id: id })
      .orderBy('line_no', 'asc')
      .select<DocumentLineRow[]>('*');
  }

  private async view(
    row: DocumentRow,
    warnings: string[],
  ): Promise<DocumentView> {
    const db = this.db();
    const [lines, customer, invoices, children] = await Promise.all([
      this.linesOf(db, row.id),
      db('sal_customers')
        .withSchema(APP)
        .where({ id: row.customer_id })
        .select<{ id: string; customer_no: string; legal_name_ar: string }[]>(
          'id',
          'customer_no',
          'legal_name_ar',
        )
        .first(),
      db('sal_invoices')
        .withSchema(APP)
        .where({ source_document_id: row.id })
        .orderBy('created_at', 'asc')
        .select<{ id: string; invoice_no: string; status: string }[]>(
          'id',
          'invoice_no',
          'status',
        ),
      db('sal_documents')
        .withSchema(APP)
        .where({ source_document_id: row.id })
        .orderBy('created_at', 'asc')
        .select<
          { id: string; doc_type: string; doc_no: string; status: string }[]
        >('id', 'doc_type', 'doc_no', 'status'),
    ]);

    return {
      ...row,
      customer: {
        id: row.customer_id,
        customer_no: customer?.customer_no ?? '',
        name: customer?.legal_name_ar ?? '',
      },
      lines,
      invoices,
      children,
      warnings,
    };
  }
}

export interface ComputedLite {
  net: string;
  service: string;
  tax: string;
  total: string;
  group: string | null;
}
