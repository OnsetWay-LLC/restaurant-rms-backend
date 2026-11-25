import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../auth/authorization/permission-check';
import { DatabaseService } from '../../database/database.service';

import {
  baseModel,
  formatDate,
  infoRow,
  salesTotalRows,
} from './receipt-common';
import type { BuildContext } from './receipt-common';
import { dec, fmt } from './receipt-money';
import type {
  ReceiptDocType,
  ReceiptLine,
  ReceiptModel,
} from './receipt.types';

const APP = 'app';

type CtxFor = (branchId: string | null) => Promise<BuildContext>;

interface ItemInfo {
  name: string;
  sku: string | null;
}

interface HeaderBase {
  id: string;
  branch_id: string;
  supplier_id?: string;
  status: string;
}

/* one purchase line after the loaders: prices WITHOUT tax, the input tax of the line */
interface PurLine {
  item_id: string | null;
  description: string | null;
  uom_id: string | null;
  qty: Decimal.Value;
  /* null for a purchase request */
  unit: Decimal.Value | null;
  net: Decimal.Value | null;
  tax_rate: Decimal.Value;
  tax_amount: Decimal.Value;
  extra: string[];
}

const MONEY_DP = 4;

/* the same rule as PurchaseTaxService.line: net = qty x price, tax = net x rate (4 decimals, half-up) */
function lineTax(
  qty: Decimal.Value,
  price: Decimal.Value,
  rate: Decimal.Value,
): { net: Decimal; tax: Decimal } {
  const net = dec(qty)
    .times(price)
    .toDecimalPlaces(MONEY_DP, Decimal.ROUND_HALF_UP);
  const tax = net
    .times(rate)
    .dividedBy(100)
    .toDecimalPlaces(MONEY_DP, Decimal.ROUND_HALF_UP);

  return { net, tax };
}

/*
 * X5 - purchasing documents in the shared receipt layout. Every purchase line
 * carries its tax group (sales tax = INPUT tax); there is NO special tax and
 * NO service charge on purchases, so those rows never appear. The printed
 * tax is the one stored on the document (invoice, order, return) or, for a
 * goods receipt that stores only the rate, the same formula the invoice uses.
 */
@Injectable()
export class PurReceiptsBuilder {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private guard(
    user: AuthenticatedUserContext,
    scope: DataScope,
    permission: string,
    branchId: string,
  ): void {
    assertBranchInScope(scope, branchId);

    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        permission,
        branchId,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot view this document.',
      });
    }
  }

  private notFound(code: string, message: string): NotFoundException {
    return new NotFoundException({ code, message });
  }

  private async load<T>(
    table: string,
    id: string,
    code: string,
    message: string,
  ): Promise<T> {
    const row = await this.db()(table)
      .withSchema(APP)
      .where({ id })
      .select<T[]>('*')
      .first();

    if (!row) throw this.notFound(code, message);

    return row;
  }

  private async supplier(
    id: string | undefined,
  ): Promise<{ name: string; tax_registration_no: string | null } | undefined> {
    if (!id) return undefined;

    const row = await this.db()('pur_suppliers')
      .withSchema(APP)
      .where({ id })
      .select<{ name: string; tax_registration_no: string | null }[]>(
        'name',
        'tax_registration_no',
      )
      .first();

    return row;
  }

  private async warehouseName(
    id: string | null | undefined,
  ): Promise<string | null> {
    if (!id) return null;

    const row = await this.db()('warehouses')
      .withSchema(APP)
      .where({ id })
      .select<{ name: string }[]>('name')
      .first();

    return row?.name ?? null;
  }

  private async branch(
    id: string,
  ): Promise<{ name: string; currency_code: string }> {
    const row = await this.db()('branches')
      .withSchema(APP)
      .where({ id })
      .select<{ name: string; currency_code: string }[]>(
        'name',
        'currency_code',
      )
      .first();

    return row ?? { name: '', currency_code: 'JOD' };
  }

  private async itemMap(
    ids: (string | null)[],
  ): Promise<Map<string, ItemInfo>> {
    const wanted = [...new Set(ids.filter((v): v is string => v !== null))];

    if (wanted.length === 0) return new Map();

    const rows = await this.db()('inv_items')
      .withSchema(APP)
      .whereIn('id', wanted)
      .select<{ id: string; name: string; sku: string | null }[]>(
        'id',
        'name',
        'sku',
      );

    return new Map(rows.map((r) => [r.id, { name: r.name, sku: r.sku }]));
  }

  private async uomMap(ids: (string | null)[]): Promise<Map<string, string>> {
    const wanted = [...new Set(ids.filter((v): v is string => v !== null))];

    if (wanted.length === 0) return new Map();

    const rows = await this.db()('uom_units')
      .withSchema(APP)
      .whereIn('id', wanted)
      .select<{ id: string; symbol: string }[]>('id', 'symbol');

    return new Map(rows.map((r) => [r.id, r.symbol]));
  }

  /* lines -> the printed lines + the totals block (no special tax, no service charge) */
  private async fill(
    model: ReceiptModel,
    ctx: BuildContext,
    purLines: PurLine[],
    grandTotal: Decimal.Value | null,
  ): Promise<void> {
    const d = model.decimals;
    const items = await this.itemMap(purLines.map((l) => l.item_id));
    const uoms = await this.uomMap(purLines.map((l) => l.uom_id));
    const lines: ReceiptLine[] = purLines.map((l) => {
      const item = l.item_id ? items.get(l.item_id) : undefined;
      const details: string[] = [];
      const unit = l.uom_id ? uoms.get(l.uom_id) : undefined;

      if (unit) details.push(unit);
      if (item?.sku) details.push(item.sku);

      details.push(...l.extra);

      return {
        name: item?.name ?? l.description ?? '',
        details,
        quantity: dec(l.qty).toString(),
        unit_price: l.unit === null ? null : fmt(l.unit, d),
        discount: null,
        line_total: l.net === null ? null : fmt(l.net, d),
        special: null,
      };
    });

    model.lines = lines;

    if (grandTotal === null) return;

    const byRate = new Map<string, Decimal>();

    for (const l of purLines) {
      const key = dec(l.tax_rate).toFixed(4);

      byRate.set(
        key,
        (byRate.get(key) ?? new Decimal(0)).plus(dec(l.tax_amount)),
      );
    }

    model.totals = salesTotalRows(
      {
        net: purLines.reduce((s, l) => s.plus(dec(l.net)), new Decimal(0)),
        discount: 0,
        service_charge: 0,
        special_tax: 0,
        taxable: null,
        tax_rows: [...byRate.entries()]
          .sort((a, b) => dec(b[0]).comparedTo(a[0]))
          .map(([rate, amount]) => ({ rate, amount })),
        grand_total: grandTotal,
        grand_label: ctx.labels.grand_total,
        items_qty: purLines.reduce(
          (s, l) => s.plus(dec(l.qty)),
          new Decimal(0),
        ),
      },
      d,
      ctx.labels,
    );
  }

  private async start(
    ctxFor: CtxFor,
    docType: ReceiptDocType,
    head: HeaderBase,
    docNo: string,
    currency: string | null,
  ): Promise<{ ctx: BuildContext; model: ReceiptModel }> {
    const ctx = await ctxFor(head.branch_id);
    const branch = await this.branch(head.branch_id);
    const model = baseModel(
      ctx,
      docType,
      head.id,
      docNo,
      currency ?? branch.currency_code,
      {
        customerFacing: false,
        branchName: branch.name,
      },
    );

    /* the branch is a normal info row on purchasing documents */
    model.header.branch_name = branch.name;

    if (['draft', 'cancelled', 'reversed', 'blocked'].includes(head.status)) {
      model.ribbon = ctx.labels.ribbons[head.status] ?? null;
    }

    return { ctx, model };
  }

  async request(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ctxFor: CtxFor,
  ) {
    const head = await this.load<
      HeaderBase & {
        request_number: string;
        warehouse_id: string | null;
        needed_by: string | null;
        created_at: Date;
      }
    >(
      'pur_purchase_requests',
      id,
      'PUR_REQUEST_NOT_FOUND',
      'Purchase request was not found.',
    );

    this.guard(user, scope, 'pur.request.view', head.branch_id);

    const lines = await this.db()('pur_purchase_request_lines')
      .withSchema(APP)
      .where({ request_id: head.id })
      .orderBy('line_no')
      .select<
        { item_id: string; uom_id: string; qty: string; notes: string | null }[]
      >('*');
    const { ctx, model } = await this.start(
      ctxFor,
      'pur_request',
      head,
      head.request_number,
      null,
    );

    model.columns = {
      item: ctx.labels.columns.item,
      qty_price: ctx.labels.quantity_only,
      total: '',
    };
    model.info = [
      ...infoRow(
        ctx.labels.document_date,
        formatDate(head.created_at, ctx.lang),
      ),
      ...infoRow(
        ctx.labels.warehouse,
        await this.warehouseName(head.warehouse_id),
      ),
      ...infoRow(
        ctx.labels.due_date,
        head.needed_by ? formatDate(head.needed_by, ctx.lang) : null,
      ),
    ];
    await this.fill(
      model,
      ctx,
      lines.map((l) => ({
        item_id: l.item_id,
        description: null,
        uom_id: l.uom_id,
        qty: l.qty,
        unit: null,
        net: null,
        tax_rate: 0,
        tax_amount: 0,
        extra: l.notes ? [l.notes] : [],
      })),
      null,
    );

    return { model, branchId: head.branch_id };
  }

  async order(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ctxFor: CtxFor,
  ) {
    const head = await this.load<
      HeaderBase & {
        po_number: string;
        warehouse_id: string;
        order_date: string;
        expected_date: string | null;
        currency_code: string | null;
        total: string;
        supplier_reference: string | null;
      }
    >(
      'pur_purchase_orders',
      id,
      'PUR_ORDER_NOT_FOUND',
      'Purchase order was not found.',
    );

    this.guard(user, scope, 'pur.order.view', head.branch_id);

    const lines = await this.db()('pur_purchase_order_lines')
      .withSchema(APP)
      .where({ order_id: head.id })
      .orderBy('line_no')
      .select<
        {
          item_id: string;
          uom_id: string;
          qty_ordered: string;
          unit_price: string;
          tax_rate: string;
          net_amount: string;
          tax_amount: string;
        }[]
      >('*');
    const { ctx, model } = await this.start(
      ctxFor,
      'pur_order',
      head,
      head.po_number,
      head.currency_code,
    );
    const supplier = await this.supplier(head.supplier_id);

    model.info = [
      ...infoRow(
        ctx.labels.document_date,
        formatDate(head.order_date, ctx.lang),
      ),
      ...infoRow(
        ctx.labels.due_date,
        head.expected_date ? formatDate(head.expected_date, ctx.lang) : null,
      ),
      ...infoRow(ctx.labels.supplier, supplier?.name),
      ...infoRow(ctx.labels.tax_number, supplier?.tax_registration_no, true),
      ...infoRow(
        ctx.labels.warehouse,
        await this.warehouseName(head.warehouse_id),
      ),
      ...infoRow(ctx.labels.reference, head.supplier_reference, true),
    ];
    await this.fill(
      model,
      ctx,
      lines.map((l) => ({
        item_id: l.item_id,
        description: null,
        uom_id: l.uom_id,
        qty: l.qty_ordered,
        unit: l.unit_price,
        net: l.net_amount,
        tax_rate: l.tax_rate,
        tax_amount: l.tax_amount,
        extra: [],
      })),
      head.total,
    );

    return { model, branchId: head.branch_id };
  }

  async goodsReceipt(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ctxFor: CtxFor,
  ) {
    const head = await this.load<
      HeaderBase & {
        grn_number: string;
        warehouse_id: string;
        receipt_date: string;
        delivery_note_no: string | null;
        order_id: string | null;
      }
    >(
      'pur_goods_receipts',
      id,
      'PUR_RECEIPT_NOT_FOUND',
      'Goods receipt was not found.',
    );

    this.guard(user, scope, 'pur.receipt.view', head.branch_id);

    const lines = await this.db()('pur_goods_receipt_lines')
      .withSchema(APP)
      .where({ receipt_id: head.id })
      .orderBy('line_no')
      .select<
        {
          item_id: string;
          uom_id: string;
          qty_received: string;
          qty_rejected: string;
          unit_cost: string;
          tax_rate: string;
        }[]
      >('*');
    const { ctx, model } = await this.start(
      ctxFor,
      'pur_receipt',
      head,
      head.grn_number,
      null,
    );
    const supplier = await this.supplier(head.supplier_id);
    const order = head.order_id
      ? await this.db()('pur_purchase_orders')
          .withSchema(APP)
          .where({ id: head.order_id })
          .select<{ po_number: string }[]>('po_number')
          .first()
      : undefined;
    const purLines: PurLine[] = lines.map((l) => {
      const t = lineTax(l.qty_received, l.unit_cost, l.tax_rate);

      return {
        item_id: l.item_id,
        description: null,
        uom_id: l.uom_id,
        qty: l.qty_received,
        unit: l.unit_cost,
        net: t.net,
        tax_rate: l.tax_rate,
        tax_amount: t.tax,
        extra: dec(l.qty_rejected).gt(0)
          ? [`${ctx.labels.rejected}: ${dec(l.qty_rejected).toString()}`]
          : [],
      };
    });
    const grand = purLines.reduce(
      (s, l) => s.plus(dec(l.net)).plus(dec(l.tax_amount)),
      new Decimal(0),
    );

    model.info = [
      ...infoRow(
        ctx.labels.document_date,
        formatDate(head.receipt_date, ctx.lang),
      ),
      ...infoRow(ctx.labels.supplier, supplier?.name),
      ...infoRow(
        ctx.labels.warehouse,
        await this.warehouseName(head.warehouse_id),
      ),
      ...infoRow(ctx.labels.reference, order?.po_number ?? null, true),
      ...infoRow(ctx.labels.reference, head.delivery_note_no, true),
    ];
    await this.fill(model, ctx, purLines, grand);

    return { model, branchId: head.branch_id };
  }

  async invoice(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ctxFor: CtxFor,
  ) {
    const head = await this.load<
      HeaderBase & {
        invoice_number: string;
        supplier_invoice_no: string;
        invoice_date: string;
        due_date: string;
        total: string;
        paid_amount: string;
      }
    >(
      'pur_invoices',
      id,
      'PUR_INVOICE_NOT_FOUND',
      'Supplier invoice was not found.',
    );

    this.guard(user, scope, 'pur.invoice.view', head.branch_id);

    const lines = await this.db()('pur_invoice_lines')
      .withSchema(APP)
      .where({ invoice_id: head.id })
      .orderBy('line_no')
      .select<
        {
          item_id: string | null;
          description: string | null;
          uom_id: string | null;
          qty: string;
          unit_price: string;
          tax_rate: string;
          net_amount: string;
          tax_amount: string;
        }[]
      >('*');
    const { ctx, model } = await this.start(
      ctxFor,
      'pur_invoice',
      head,
      head.invoice_number,
      null,
    );
    const supplier = await this.supplier(head.supplier_id);

    model.info = [
      ...infoRow(
        ctx.labels.invoice_date,
        formatDate(head.invoice_date, ctx.lang),
      ),
      ...infoRow(ctx.labels.due_date, formatDate(head.due_date, ctx.lang)),
      ...infoRow(ctx.labels.supplier, supplier?.name),
      ...infoRow(ctx.labels.tax_number, supplier?.tax_registration_no, true),
      ...infoRow(
        ctx.labels.supplier_invoice_no,
        head.supplier_invoice_no,
        true,
      ),
    ];
    await this.fill(
      model,
      ctx,
      lines.map((l) => ({
        item_id: l.item_id,
        description: l.description,
        uom_id: l.uom_id,
        qty: l.qty,
        unit: l.unit_price,
        net: l.net_amount,
        tax_rate: l.tax_rate,
        tax_amount: l.tax_amount,
        extra: [],
      })),
      head.total,
    );

    if (dec(head.paid_amount).gt(0)) {
      model.payments.push({
        key: 'paid',
        label: ctx.labels.paid,
        value: fmt(head.paid_amount, model.decimals),
        kind: 'money',
      });
      model.payments.push({
        key: 'balance',
        label: ctx.labels.balance,
        value: fmt(dec(head.total).minus(head.paid_amount), model.decimals),
        kind: 'strong',
      });
    }

    return { model, branchId: head.branch_id };
  }

  async purchaseReturn(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ctxFor: CtxFor,
  ) {
    const head = await this.load<
      HeaderBase & {
        return_number: string;
        warehouse_id: string;
        return_date: string;
        reason: string;
        total: string;
      }
    >(
      'pur_returns',
      id,
      'PUR_RETURN_NOT_FOUND',
      'Purchase return was not found.',
    );

    this.guard(user, scope, 'pur.return.view', head.branch_id);

    const lines = await this.db()('pur_return_lines')
      .withSchema(APP)
      .where({ return_id: head.id })
      .orderBy('line_no')
      .select<
        {
          item_id: string;
          uom_id: string;
          qty: string;
          unit_cost: string;
          tax_rate: string;
          net_amount: string;
          tax_amount: string;
          reason: string | null;
        }[]
      >('*');
    const { ctx, model } = await this.start(
      ctxFor,
      'pur_return',
      head,
      head.return_number,
      null,
    );
    const supplier = await this.supplier(head.supplier_id);

    model.info = [
      ...infoRow(
        ctx.labels.document_date,
        formatDate(head.return_date, ctx.lang),
      ),
      ...infoRow(ctx.labels.supplier, supplier?.name),
      ...infoRow(
        ctx.labels.warehouse,
        await this.warehouseName(head.warehouse_id),
      ),
      ...infoRow(ctx.labels.reason, head.reason),
    ];
    await this.fill(
      model,
      ctx,
      lines.map((l) => ({
        item_id: l.item_id,
        description: null,
        uom_id: l.uom_id,
        qty: l.qty,
        unit: l.unit_cost,
        net: l.net_amount,
        tax_rate: l.tax_rate,
        tax_amount: l.tax_amount,
        extra: l.reason ? [l.reason] : [],
      })),
      head.total,
    );

    return { model, branchId: head.branch_id };
  }
}
