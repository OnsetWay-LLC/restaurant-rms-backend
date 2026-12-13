import type { Knex } from 'knex';

import { APP } from './qr.constants';
import { trackerItemStatusOf } from './qr-tracker.service';
import type { TrackerItemStatus } from './qr-tracker.service';

const WINDOW_MS = 12 * 60 * 60 * 1000;

type OrderStage = 'accepted' | 'in_kitchen' | 'ready' | 'served' | 'cancelled';

export interface SentDraftView {
  id: string;
  status: string;
  mode: string | null;
  submitted_at: Date | null;
  reject_reason: string | null;
  order_no: string | null;
  /* the key is always present: its presence tells the screen the kitchen is tracked */
  order_status: OrderStage | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  served_at: Date | null;
  items: {
    name: string;
    quantity: number;
    status: TrackerItemStatus;
    notes: string | null;
  }[];
  vibrate: boolean;
}

interface DraftRowLite {
  id: string;
  status: string;
  mode: string | null;
  submitted_at: Date | null;
  reject_reason: string | null;
  converted_order_id: string | null;
  converted_at: Date | null;
  ready_alerted_at: Date | null;
}

const latest = (dates: (Date | null | undefined)[]): Date | null => {
  const times = dates.flatMap((d) => (d ? [new Date(d).getTime()] : []));

  return times.length > 0 ? new Date(Math.max(...times)) : null;
};

/*
 * C1: the batches the guests of a table sent in the last 12 hours, newest
 * first, each tracking ITS OWN items (draft item -> order line -> KDS item).
 * Names only: no technical ids. `vibrate` is true once per "ready": the first
 * read after the batch became ready claims ready_alerted_at; a recall
 * (no longer ready) clears it so the next ready rings again.
 */
export async function sentDraftsOf(
  db: Knex,
  tableId: string,
): Promise<SentDraftView[]> {
  const drafts = await db('qr_order_drafts')
    .withSchema(APP)
    .where({ table_id: tableId })
    .whereIn('status', ['submitted', 'converting', 'converted', 'rejected'])
    .where('created_at', '>', new Date(Date.now() - WINDOW_MS))
    .orderBy('created_at', 'desc')
    .limit(20)
    .select<DraftRowLite[]>(
      'id',
      'status',
      'mode',
      'submitted_at',
      'reject_reason',
      'converted_order_id',
      'converted_at',
      'ready_alerted_at',
    );

  if (drafts.length === 0) return [];

  const draftIds = drafts.map((d) => d.id);
  const items = await db('qr_order_draft_items')
    .withSchema(APP)
    .whereIn('draft_id', draftIds)
    .orderBy('created_at', 'asc')
    .select<
      {
        draft_id: string;
        name: string;
        quantity: string;
        notes: string | null;
        order_line_id: string | null;
      }[]
    >('draft_id', 'name', 'quantity', 'notes', 'order_line_id');
  const lineIds = items.flatMap((i) =>
    i.order_line_id ? [i.order_line_id] : [],
  );
  const orderIds = drafts.flatMap((d) =>
    d.converted_order_id ? [d.converted_order_id] : [],
  );
  const [lines, kds, orders] = await Promise.all([
    lineIds.length
      ? db('pos_order_lines').withSchema(APP).whereIn('id', lineIds).select<
          {
            id: string;
            status: string;
            kitchen_status: string;
            ready_at: Date | null;
          }[]
        >('id', 'status', 'kitchen_status', 'ready_at')
      : Promise.resolve([]),
    lineIds.length
      ? db('kds_ticket_items')
          .withSchema(APP)
          .whereIn('line_id', lineIds)
          .select<
            {
              line_id: string;
              status: string;
              ready_at: Date | null;
              bumped_at: Date | null;
            }[]
          >('line_id', 'status', 'ready_at', 'bumped_at')
      : Promise.resolve([]),
    orderIds.length
      ? db('pos_orders')
          .withSchema(APP)
          .whereIn('id', orderIds)
          .select<{ id: string; status: string; daily_no: number }[]>(
            'id',
            'status',
            'daily_no',
          )
      : Promise.resolve([]),
  ]);
  const lineById = new Map(lines.map((l) => [l.id, l]));
  const kdsByLine = new Map(kds.map((k) => [k.line_id, k]));
  const orderById = new Map(orders.map((o) => [o.id, o]));
  const out: SentDraftView[] = [];

  for (const draft of drafts) {
    const mine = items.filter((i) => i.draft_id === draft.id);
    const order = draft.converted_order_id
      ? orderById.get(draft.converted_order_id)
      : undefined;
    const placed = draft.status === 'converted' ? order : undefined;
    const converted = placed !== undefined;
    const view: SentDraftView = {
      id: draft.id,
      status: draft.status,
      mode: draft.mode,
      submitted_at: draft.submitted_at,
      reject_reason: draft.reject_reason,
      order_no: placed ? String(placed.daily_no) : null,
      order_status: null,
      accepted_at: converted ? draft.converted_at : null,
      ready_at: null,
      served_at: null,
      items: [],
      vibrate: false,
    };
    const states: TrackerItemStatus[] = [];
    let touchedKitchen = false;

    for (const item of mine) {
      let status: TrackerItemStatus = 'waiting';

      if (draft.status === 'rejected') {
        status = 'cancelled';
      } else if (converted && item.order_line_id) {
        const line = lineById.get(item.order_line_id);
        const k = kdsByLine.get(item.order_line_id);

        if (k) {
          touchedKitchen = true;
          status = trackerItemStatusOf(k.status);
        } else if (line) {
          if (line.status !== 'active') status = 'cancelled';
          else if (line.kitchen_status === 'ready') status = 'ready';
          else if (line.kitchen_status === 'served') status = 'served';
          if (line.kitchen_status !== 'pending') touchedKitchen = true;
        }
      }

      states.push(status);
      view.items.push({
        name: item.name,
        quantity: Math.max(1, Math.round(Number(item.quantity)) || 1),
        status,
        notes: item.notes,
      });
    }

    if (draft.status === 'rejected') {
      view.order_status = 'cancelled';
    } else if (placed) {
      const live = states.filter((s) => s !== 'cancelled');
      const gone = ['voided', 'cancelled'].includes(placed.status);

      if (gone || live.length === 0) {
        view.order_status = 'cancelled';
      } else if (['served', 'paid', 'closed'].includes(placed.status)) {
        view.order_status = 'served';
      } else if (live.every((s) => s === 'ready' || s === 'served')) {
        view.order_status = 'ready';
      } else if (touchedKitchen) {
        view.order_status = 'in_kitchen';
      } else {
        view.order_status = 'accepted';
      }

      const readyTimes = mine.flatMap((i) => {
        const line = i.order_line_id
          ? lineById.get(i.order_line_id)
          : undefined;
        const k = i.order_line_id ? kdsByLine.get(i.order_line_id) : undefined;

        return [k?.ready_at, k?.ready_at ? null : line?.ready_at];
      });

      if (view.order_status === 'ready' || view.order_status === 'served') {
        view.ready_at = latest(readyTimes);
      }

      if (view.order_status === 'served') {
        view.served_at = latest(
          mine.map((i) =>
            i.order_line_id ? kdsByLine.get(i.order_line_id)?.bumped_at : null,
          ),
        );
      }
    }

    if (view.order_status === 'ready') {
      const claimed = await db('qr_order_drafts')
        .withSchema(APP)
        .where({ id: draft.id })
        .whereNull('ready_alerted_at')
        .update({ ready_alerted_at: new Date() });

      view.vibrate = claimed > 0;
    } else if (draft.ready_alerted_at && view.order_status !== 'served') {
      await db('qr_order_drafts')
        .withSchema(APP)
        .where({ id: draft.id })
        .update({ ready_alerted_at: null });
    }

    out.push(view);
  }

  return out;
}
