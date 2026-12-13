import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import { loadRouting } from './kds-routing';
import type { PrintSource, RoutingSettings } from './kds-routing';
import type { PrintDocument, PrintItemLine } from './printer-provider';
import { APP } from './kds.types';

export type JobKind = 'order' | 'addition' | 'void' | 'reprint' | 'expo';

export interface RoutedItem {
  line: PrintItemLine;
  station_id: string | null;
}

export interface OrderContext {
  daily_no: number;
  order_type: string;
  table_code: string | null;
  source: PrintSource;
  service_type: 'dine_in' | 'takeaway' | 'delivery';
  scheduled_for: Date | null;
}

interface BuildParams {
  branchId: string;
  orderId: string | null;
  ctx: OrderContext;
  routing: RoutingSettings;
  kind: JobKind;
  items: RoutedItem[];
  /* the kitchen ticket of each station of the batch (null key = no station) */
  ticketOf: Map<string | null, string | null>;
  requestedBy: string | null;
  test?: boolean;
  simulateFault?: boolean;
  firedAt?: Date | null;
}

export interface BatchPart {
  ticketId: string;
  stationId: string | null;
  itemIds: string[];
}

const JOB_SOURCE: Record<PrintSource, string> = {
  pos: 'pos',
  qr: 'table_qr',
  online: 'online',
  kiosk: 'kiosk',
};

/*
 * Turns the items just fired for an order into print jobs, by the branch's
 * routing mode: whole ticket / sheet per station / stations + expo / whole
 * order per station with the station's own items in bold.
 */
@Injectable()
export class KdsPrintRouterService {
  constructor(private readonly databaseService: DatabaseService) {}

  /* ---------- the order behind a batch ---------- */

  async orderContext(
    trx: Knex.Transaction,
    orderId: string,
  ): Promise<OrderContext | null> {
    const o = await trx('pos_orders as o')
      .withSchema(APP)
      .leftJoin('tbl_tables as t', 't.id', 'o.table_id')
      .leftJoin('drc_orders as d', 'd.pos_order_id', 'o.id')
      .where('o.id', orderId)
      .select<
        {
          daily_no: number;
          order_type: string;
          table_code: string | null;
          source_channel: string | null;
          client_generated_id: string | null;
          drc_type: string | null;
          drc_scheduled: Date | null;
        }[]
      >(
        'o.daily_no',
        'o.order_type',
        't.code as table_code',
        'o.source_channel',
        'o.client_generated_id',
        'd.order_type as drc_type',
        'd.scheduled_for as drc_scheduled',
      )
      .first();

    if (!o) return null;

    let source: PrintSource = 'pos';

    if (o.order_type === 'kiosk' || o.source_channel === 'kiosk')
      source = 'kiosk';
    else if (
      o.drc_type !== null ||
      ['web', 'app', 'online', 'direct', 'store'].includes(
        o.source_channel ?? '',
      )
    )
      source = 'online';
    else if (
      o.order_type === 'qr_order' ||
      (o.client_generated_id ?? '').startsWith('qr-draft-')
    )
      source = 'qr';

    const raw = o.drc_type ?? o.order_type;
    const service_type: OrderContext['service_type'] =
      raw === 'delivery'
        ? 'delivery'
        : raw === 'dine_in' || raw === 'qr_order'
          ? 'dine_in'
          : 'takeaway';

    return {
      daily_no: o.daily_no,
      order_type: o.order_type,
      table_code: o.table_code,
      source,
      service_type,
      scheduled_for: o.drc_scheduled,
    };
  }

  autoPrintOn(routing: RoutingSettings, source: PrintSource): boolean {
    return routing[`auto_print_${source}` as const];
  }

  /* ---------- printers ---------- */

  private async defaultPrinter(
    trx: Knex.Transaction,
    branchId: string,
  ): Promise<string | null> {
    const row = await trx('kds_printers')
      .withSchema(APP)
      .where({
        branch_id: branchId,
        purpose: 'kitchen_tickets',
        is_default_for_purpose: true,
        is_active: true,
      })
      .select<{ id: string }[]>('id')
      .first();

    return row?.id ?? null;
  }

  private async stationPrinters(
    trx: Knex.Transaction,
    stationIds: string[],
  ): Promise<Map<string, string | null>> {
    if (stationIds.length === 0) return new Map();

    const rows = await trx('kds_station_settings')
      .withSchema(APP)
      .whereIn('station_id', stationIds)
      .select<{ station_id: string; printer_id: string | null }[]>(
        'station_id',
        'printer_id',
      );

    return new Map(rows.map((r) => [r.station_id, r.printer_id]));
  }

  /* ---------- a fired batch ---------- */

  /*
   * One call per (order, send batch): `parts` are the tickets of the batch with
   * the items that were just fired. Returns the ids of the jobs created.
   */
  async enqueueBatch(
    trx: Knex.Transaction,
    branchId: string,
    orderId: string,
    parts: BatchPart[],
    requestedBy: string | null,
  ): Promise<string[]> {
    const ctx = await this.orderContext(trx, orderId);

    if (!ctx) return [];

    const routing = await loadRouting(trx, branchId);

    if (!this.autoPrintOn(routing, ctx.source)) return [];

    /* an addition: the order already printed once */
    const before = await trx('kds_print_jobs')
      .withSchema(APP)
      .where({ order_id: orderId, is_test: false })
      .whereNot({ status: 'failed' })
      .select<{ id: string }[]>('id')
      .first();
    let kind: JobKind = before ? 'addition' : 'order';
    let itemIds = parts.flatMap((p) => p.itemIds);

    if (kind === 'addition' && routing.additions === 'full_reprint') {
      kind = 'reprint';

      const all = await trx('kds_ticket_items as i')
        .withSchema(APP)
        .join('kds_tickets as t', 't.id', 'i.ticket_id')
        .where('t.order_id', orderId)
        .whereNotIn('i.status', ['voided'])
        .select<{ id: string }[]>('i.id');

      itemIds = all.map((a) => a.id);
    }

    const items = await this.loadItems(trx, orderId, itemIds, routing);
    const ticketOf = new Map<string | null, string | null>();

    for (const p of parts) ticketOf.set(p.stationId, p.ticketId);

    /* a full reprint may include stations that are not in this batch */
    if (kind === 'reprint') {
      const t = await trx('kds_tickets')
        .withSchema(APP)
        .where({ order_id: orderId })
        .select<{ id: string; station_id: string | null }[]>(
          'id',
          'station_id',
        );

      for (const row of t)
        if (!ticketOf.has(row.station_id)) ticketOf.set(row.station_id, row.id);
    }

    return this.build(trx, {
      branchId,
      orderId,
      ctx,
      routing,
      kind,
      items,
      ticketOf,
      requestedBy,
    });
  }

  private async loadItems(
    trx: Knex.Transaction,
    orderId: string,
    itemIds: string[],
    routing: RoutingSettings,
  ): Promise<RoutedItem[]> {
    if (itemIds.length === 0) return [];

    const rows = await trx('kds_ticket_items as i')
      .withSchema(APP)
      .join('kds_tickets as t', 't.id', 'i.ticket_id')
      .join('pos_order_lines as l', 'l.id', 'i.line_id')
      .leftJoin('kds_stations as s', 's.id', 't.station_id')
      .whereIn('i.id', itemIds)
      .orderBy([{ column: 'i.course' }, { column: 'l.line_no' }])
      .select<
        {
          line_id: string;
          name: string;
          quantity: string;
          course: number;
          notes: string | null;
          builder: unknown;
          station_id: string | null;
          station_name: string | null;
          combo_line_id: string | null;
          meal_name: string | null;
        }[]
      >(
        'i.line_id',
        'i.name',
        'i.quantity',
        'i.course',
        'l.notes',
        'l.builder',
        't.station_id',
        's.name as station_name',
        'l.combo_line_id',
        trx.raw(
          `(SELECT c.combo_snapshot->>'name' FROM ${APP}.pos_order_lines c WHERE c.combo_line_id = l.combo_line_id AND c.combo_snapshot IS NOT NULL LIMIT 1) AS meal_name`,
        ),
      );
    const mods = await trx('pos_order_line_modifiers')
      .withSchema(APP)
      .whereIn(
        'line_id',
        rows.map((r) => r.line_id),
      )
      .select<{ line_id: string; name: string }[]>('line_id', 'name');
    /* the meal number inside the order: 1, 2, 3 by the first line of each meal */
    const meals = await trx('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: orderId })
      .whereNotNull('combo_line_id')
      .groupBy('combo_line_id')
      .orderByRaw('min(line_no)')
      .select<{ combo_line_id: string }[]>('combo_line_id');
    const seq = new Map(meals.map((m, i) => [m.combo_line_id, i + 1]));

    return rows.map((r) => ({
      station_id: r.station_id,
      line: {
        name: r.name,
        quantity: r.quantity,
        course: r.course,
        notes: r.notes,
        modifiers: [
          ...mods.filter((m) => m.line_id === r.line_id).map((m) => m.name),
          ...this.builderLines(r.builder),
        ],
        station_id: r.station_id,
        station_name: r.station_name,
        meal_name: routing.meal_label ? r.meal_name : null,
        meal_seq:
          routing.meal_label && r.combo_line_id
            ? (seq.get(r.combo_line_id) ?? null)
            : null,
      },
    }));
  }

  private builderLines(builder: unknown): string[] {
    const picks = (builder as { picks?: unknown } | null)?.picks;

    if (!Array.isArray(picks)) return [];

    return (
      picks as { group_name?: string | null; option_name?: string | null }[]
    ).map((p) => `${p.group_name ?? ''}: ${p.option_name ?? ''}`);
  }

  /* ---------- the jobs of one batch, by mode ---------- */

  async build(trx: Knex.Transaction, p: BuildParams): Promise<string[]> {
    if (p.items.length === 0) return [];

    const groups = new Map<string | null, RoutedItem[]>();

    for (const item of p.items) {
      const list = groups.get(item.station_id);

      if (list) list.push(item);
      else groups.set(item.station_id, [item]);
    }

    const stationIds = [...groups.keys()].filter(
      (k): k is string => k !== null,
    );
    const stationPrinter = await this.stationPrinters(trx, stationIds);
    const fallbackDefault = await this.defaultPrinter(trx, p.branchId);
    const whole = p.routing.whole_printer_id ?? fallbackDefault;
    const ordered = [...groups.keys()].sort((a, b) => {
      if (a === null) return 1;
      if (b === null) return -1;

      const an = groups.get(a)?.[0]?.line.station_name ?? '';
      const bn = groups.get(b)?.[0]?.line.station_name ?? '';

      return an.localeCompare(bn);
    });
    const firstTicket = [...p.ticketOf.values()].find((t) => t) ?? null;
    const specs: {
      kind: JobKind;
      printer: string | null;
      ticket: string | null;
      station: string | null;
      lines: PrintItemLine[];
      part: number | null;
    }[] = [];
    const plain = (items: RoutedItem[]): PrintItemLine[] =>
      items.map((i) => ({ ...i.line }));
    const mode = p.routing.mode;
    const baseKind: JobKind = p.kind === 'reprint' ? 'reprint' : p.kind;

    if (mode === 'whole_ticket') {
      specs.push({
        kind: baseKind,
        printer: whole,
        ticket: firstTicket,
        station: null,
        lines: plain(p.items),
        part: null,
      });
    } else if (mode === 'whole_with_highlight') {
      ordered.forEach((station) => {
        specs.push({
          kind: baseKind,
          printer:
            station === null
              ? whole
              : (stationPrinter.get(station) ?? fallbackDefault),
          ticket: p.ticketOf.get(station) ?? firstTicket,
          station,
          lines: p.items.map((i) => ({
            ...i.line,
            highlight: i.station_id === station,
          })),
          part: null,
        });
      });
    } else {
      ordered.forEach((station, idx) => {
        specs.push({
          kind: baseKind,
          printer:
            station === null
              ? fallbackDefault
              : (stationPrinter.get(station) ?? fallbackDefault),
          ticket: p.ticketOf.get(station) ?? firstTicket,
          station,
          lines: plain(groups.get(station) ?? []),
          part: idx + 1,
        });
      });

      if (mode === 'by_station_with_expo') {
        specs.push({
          kind: 'expo',
          printer: p.routing.expo_printer_id ?? whole,
          ticket: firstTicket,
          station: null,
          lines: p.items.map((i) => ({ ...i.line, check: true })),
          part: null,
        });
      }
    }

    const partCount =
      mode === 'by_station' || mode === 'by_station_with_expo'
        ? ordered.length
        : null;
    const base = Date.now();
    const lead = p.routing.scheduled_lead_minutes * 60_000;
    const waitUntil =
      !p.test &&
      p.ctx.scheduled_for &&
      p.routing.scheduled_print === 'before_time'
        ? new Date(new Date(p.ctx.scheduled_for).getTime() - lead)
        : null;
    const ids: string[] = [];
    let n = 0;

    for (const spec of specs) {
      /* no printer for that station: digital KDS only, no job and no error */
      if (!spec.printer) continue;

      const at = new Date(base + n);
      const attemptAt = waitUntil && waitUntil > at ? waitUntil : at;
      const label = p.ctx.table_code;
      const doc: Omit<PrintDocument, 'job_id'> = {
        ticket_id: spec.ticket ?? '',
        reprint: spec.kind === 'reprint',
        kind: spec.kind,
        order_no: p.ctx.daily_no,
        order_type: p.ctx.order_type,
        table_code: label,
        station_name:
          spec.station !== null
            ? (groups.get(spec.station)?.[0]?.line.station_name ?? null)
            : null,
        fired_at: (p.firedAt ?? new Date()).toISOString(),
        items: spec.lines,
        part_no: spec.kind === 'expo' ? null : spec.part,
        part_count: spec.kind === 'expo' ? null : partCount,
        source: JOB_SOURCE[p.ctx.source],
        service_type: p.ctx.service_type,
        table_label: label,
        scheduled_for: p.ctx.scheduled_for
          ? new Date(p.ctx.scheduled_for).toISOString()
          : null,
        show_source: p.routing.show_source,
        test: p.test === true,
        simulate_fault: p.simulateFault === true && n === 0,
      };
      const [job] = await trx('kds_print_jobs')
        .withSchema(APP)
        .insert({
          branch_id: p.branchId,
          ticket_id: spec.ticket,
          station_id: spec.station,
          printer_id: spec.printer,
          kind: spec.kind,
          order_id: p.orderId,
          part_no: doc.part_no ?? null,
          part_count: doc.part_count ?? null,
          source: doc.source,
          service_type: doc.service_type,
          table_label: label,
          scheduled_for: p.ctx.scheduled_for,
          is_test: p.test === true,
          payload: JSON.stringify(doc),
          requested_by: p.requestedBy,
          created_at: at,
          next_attempt_at: attemptAt,
        })
        .returning<{ id: string }[]>('id');

      ids.push(job.id);
      n += 1;
    }

    return ids;
  }

  /* ---------- a voided item ---------- */

  async enqueueVoid(
    trx: Knex.Transaction,
    ticketId: string,
    itemId: string,
  ): Promise<string[]> {
    const t = await trx('kds_tickets as t')
      .withSchema(APP)
      .join('kds_ticket_items as i', 'i.ticket_id', 't.id')
      .where({ 't.id': ticketId, 'i.id': itemId })
      .select<
        {
          branch_id: string;
          order_id: string;
          station_id: string | null;
          name: string;
          quantity: string;
        }[]
      >('t.branch_id', 't.order_id', 't.station_id', 'i.name', 'i.quantity')
      .first();

    if (!t) return [];

    const routing = await loadRouting(trx, t.branch_id);

    if (!routing.void_ticket) return [];

    const ctx = await this.orderContext(trx, t.order_id);

    if (!ctx || !this.autoPrintOn(routing, ctx.source)) return [];

    /* only an item that was printed needs a void sheet */
    const printed = await trx('kds_print_jobs')
      .withSchema(APP)
      .where({ order_id: t.order_id, is_test: false })
      .whereIn('status', ['printed', 'simulated', 'queued', 'rerouted'])
      .select<{ id: string }[]>('id')
      .first();

    if (!printed) return [];

    const stations = await this.stationPrinters(
      trx,
      t.station_id ? [t.station_id] : [],
    );
    const fallbackDefault = await this.defaultPrinter(trx, t.branch_id);
    const whole = routing.whole_printer_id ?? fallbackDefault;
    const stationPrinter = t.station_id
      ? (stations.get(t.station_id) ?? null)
      : null;
    const targets = new Set<string>();

    const main =
      stationPrinter ??
      (routing.mode === 'whole_ticket' ? whole : fallbackDefault);

    if (main) targets.add(main);

    if (routing.mode === 'by_station_with_expo') {
      const expo = routing.expo_printer_id ?? whole;

      if (expo) targets.add(expo);
    }

    const ids: string[] = [];
    const line: PrintItemLine = {
      name: t.name,
      quantity: t.quantity,
      course: 1,
      notes: null,
      modifiers: [],
      station_id: t.station_id,
      void: true,
    };
    let n = 0;

    for (const printer of targets) {
      const at = new Date(Date.now() + n);
      const doc: Omit<PrintDocument, 'job_id'> = {
        ticket_id: ticketId,
        reprint: false,
        kind: 'void',
        order_no: ctx.daily_no,
        order_type: ctx.order_type,
        table_code: ctx.table_code,
        station_name: null,
        fired_at: at.toISOString(),
        items: [line],
        source: JOB_SOURCE[ctx.source],
        service_type: ctx.service_type,
        table_label: ctx.table_code,
        scheduled_for: null,
        show_source: routing.show_source,
      };
      const [job] = await trx('kds_print_jobs')
        .withSchema(APP)
        .insert({
          branch_id: t.branch_id,
          ticket_id: ticketId,
          station_id: t.station_id,
          printer_id: printer,
          kind: 'void',
          order_id: t.order_id,
          source: doc.source,
          service_type: doc.service_type,
          table_label: ctx.table_code,
          payload: JSON.stringify(doc),
          created_at: at,
          next_attempt_at: at,
        })
        .returning<{ id: string }[]>('id');

      ids.push(job.id);
      n += 1;
    }

    return ids;
  }

  /* ---------- R3: a test print with the routing as it is on screen ---------- */

  async enqueueTest(
    trx: Knex.Transaction,
    branchId: string,
    scenario: string,
    routing: RoutingSettings,
    userId: string,
  ): Promise<string[]> {
    const stations = await trx('kds_stations')
      .withSchema(APP)
      .where({ branch_id: branchId, is_active: true })
      .orderBy('name')
      .limit(4)
      .select<{ id: string; name: string }[]>('id', 'name');
    const ctx: OrderContext = {
      daily_no: 0,
      order_type: scenario === 'online' ? 'delivery' : 'dine_in',
      table_code: scenario === 'online' ? null : '5',
      source: scenario === 'online' ? 'online' : 'qr',
      service_type: scenario === 'online' ? 'delivery' : 'dine_in',
      scheduled_for: null,
    };
    const spots: { id: string | null; name: string | null }[] =
      stations.length > 0 ? stations : [{ id: null, name: null }];
    const items: RoutedItem[] = [];
    let k = 0;

    for (const st of spots) {
      k += 1;
      items.push({
        station_id: st.id,
        line: {
          name: `Test item ${k}`,
          quantity: '1',
          course: 1,
          notes: null,
          modifiers: [],
          station_id: st.id,
          station_name: st.name,
          meal_name:
            scenario === 'meal' && routing.meal_label ? 'Test meal' : null,
          meal_seq: scenario === 'meal' && routing.meal_label ? 1 : null,
        },
      });
    }

    const kind: JobKind =
      scenario === 'addition'
        ? 'addition'
        : scenario === 'void'
          ? 'void'
          : 'order';
    const ticketOf = new Map<string | null, string | null>(
      spots.map((s) => [s.id, null]),
    );

    if (scenario === 'void') {
      for (const i of items) i.line.void = true;
    }

    return this.build(trx, {
      branchId,
      orderId: null,
      ctx,
      routing,
      kind,
      items: scenario === 'addition' ? items.slice(0, 1) : items,
      ticketOf,
      requestedBy: userId,
      test: true,
      simulateFault: scenario === 'fault',
    });
  }
}
