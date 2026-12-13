import type { Knex } from 'knex';

import { sanitizeLayout } from '../../../kds/print-layout';
import { APP } from '../qr.constants';

interface KioskPrinter {
  id: string;
  name: string;
  provider_key: string;
  connection_type: string;
  paper_width: string;
  copies: number;
  layout: Record<string, unknown> | null;
}

interface OrderForPrint {
  id: string;
  branch_id: string;
  terminal_id: string;
  pos_order_id: string | null;
  daily_no: number | null;
  order_type: string;
  amount: string | null;
  currency_code: string | null;
  payment_method: string;
}

const CODE_OF: Record<string, string> = {
  PRINTER_OFFLINE: 'PRINTER_UNREACHABLE',
  PRINTER_OUT_OF_PAPER: 'PRINTER_PAPER_OUT',
};

/* D4/D7: the kiosk-receipt printer of one kiosk: "selected" first, then the default, then the newest */
export async function kioskPrinterFor(
  db: Knex,
  branchId: string,
  terminalId: string,
): Promise<KioskPrinter | null> {
  const row = await db('kds_printers')
    .withSchema(APP)
    .where({ branch_id: branchId, purpose: 'kiosk_receipts', is_active: true })
    .whereRaw("(kiosk_scope = 'all' OR ?::uuid = ANY(kiosk_device_ids))", [
      terminalId,
    ])
    .orderByRaw(
      "(kiosk_scope = 'selected') DESC, is_default_for_purpose DESC, created_at DESC",
    )
    .select<KioskPrinter[]>(
      'id',
      'name',
      'provider_key',
      'connection_type',
      'paper_width',
      'copies',
      'layout',
    )
    .first();

  return row ?? null;
}

async function einvoiceOn(db: Knex, branchId: string): Promise<boolean> {
  const row = await db('branches as b')
    .withSchema(APP)
    .join('ein_country_settings as e', 'e.country_code', 'b.country_code')
    .where({ 'b.id': branchId, 'e.enabled': true })
    .select<{ country_code: string }[]>('e.country_code')
    .first();

  return Boolean(row);
}

/* D7: `receipt` of GET /public/kiosk/setup (null = no kiosk printer: the kiosk prints from the browser) */
export async function receiptSetup(
  db: Knex,
  branchId: string,
  terminalId: string,
) {
  const printer = await kioskPrinterFor(db, branchId, terminalId);

  if (!printer) return null;

  const layout =
    printer.layout ??
    sanitizeLayout(
      { paper: printer.paper_width, copies: printer.copies },
      'kiosk_receipts',
      await einvoiceOn(db, branchId),
    );

  return {
    mode: printer.connection_type === 'network' ? 'server' : 'device',
    printer_name: printer.name,
    paper: printer.paper_width,
    layout,
  };
}

/*
 * D8: one print job per kiosk order and kind (idempotent), only for a network
 * printer (mode "server"). Never throws: a printing problem must not touch the sale.
 */
export async function enqueueKioskPrint(
  db: Knex,
  row: OrderForPrint,
  kind: 'receipt' | 'ticket',
): Promise<void> {
  try {
    const printer = await kioskPrinterFor(db, row.branch_id, row.terminal_id);

    if (!printer || printer.connection_type !== 'network') return;

    const exists = await db('kds_print_jobs')
      .withSchema(APP)
      .where({ kiosk_order_id: row.id, kind })
      .select<{ id: string }[]>('id')
      .first();

    if (exists) return;

    const lines = row.pos_order_id
      ? await db('pos_order_lines')
          .withSchema(APP)
          .where({ order_id: row.pos_order_id, status: 'active' })
          .orderBy('line_no')
          .select<
            {
              name: string;
              quantity: string;
              course: number;
              notes: string | null;
            }[]
          >('name', 'quantity', 'course', 'notes')
      : [];
    const layout =
      printer.layout ??
      sanitizeLayout(
        { paper: printer.paper_width, copies: printer.copies },
        'kiosk_receipts',
        await einvoiceOn(db, row.branch_id),
      );

    await db('kds_print_jobs')
      .withSchema(APP)
      .insert({
        branch_id: row.branch_id,
        printer_id: printer.id,
        kind,
        document: 'kiosk_receipt',
        kiosk_order_id: row.id,
        order_id: row.pos_order_id,
        payload: JSON.stringify({
          ticket_id: row.id,
          reprint: false,
          order_no: row.daily_no ?? 0,
          order_type: row.order_type,
          table_code: null,
          station_name: null,
          fired_at: null,
          items: lines.map((l) => ({
            name: l.name,
            quantity: l.quantity,
            course: l.course,
            notes: l.notes,
            modifiers: [],
          })),
          document: 'kiosk_receipt',
          receipt_kind: kind,
          amount: row.amount,
          currency_code: row.currency_code,
          payment_method: row.payment_method,
          layout,
        }),
      });
  } catch {
    /* printing never blocks the sale */
  }
}

/* D8: `receipt_print` of the kiosk replies; null when no job exists for the current state */
export async function receiptPrintOf(
  db: Knex,
  orderId: string,
  status: string,
  paymentMethod: string,
) {
  const kind =
    status === 'confirmed'
      ? 'receipt'
      : status === 'awaiting_payment' && paymentMethod === 'counter'
        ? 'ticket'
        : null;

  if (!kind) return null;

  const job = await db('kds_print_jobs as j')
    .withSchema(APP)
    .leftJoin('kds_printers as p', 'p.id', 'j.printer_id')
    .where({ 'j.kiosk_order_id': orderId, 'j.kind': kind })
    .orderBy('j.created_at', 'desc')
    .select<
      { status: string; error_code: string | null; name: string | null }[]
    >('j.status', 'j.error_code', 'p.name')
    .first();

  if (!job) return null;

  return {
    status:
      job.status === 'printed'
        ? 'printed'
        : job.status === 'failed'
          ? 'failed'
          : 'queued',
    printer_name: job.name,
    error_code: job.error_code
      ? (CODE_OF[job.error_code] ?? job.error_code)
      : null,
  };
}
