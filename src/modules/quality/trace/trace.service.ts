import { Injectable } from '@nestjs/common';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { APP, notFound, rawRows, scopeSql } from '../common/quality.util';
import type { Db } from '../common/quality.util';

export interface TraceBatch {
  id: string;
  batch_no: string;
  expiry_date: string;
  item_id: string;
  item_name: string;
  is_blocked: boolean;
  supplier_name: string | null;
}

export interface TraceOrder {
  order_id: string;
  branch_id: string;
  business_date: string;
  daily_no: number;
  status: string;
  customer_id: string | null;
  line_id: string;
  item_name: string;
  qty: string;
  depth: number;
  via_batch_id: string;
}

export interface TraceProduction {
  production_id: string;
  production_no: string;
  output_batch_id: string | null;
  depth: number;
  from_batch_id: string;
}

export interface TraceOtherUse {
  movement_type: string;
  source_type: string;
  qty: string;
  from_batch_id: string;
}

export interface ForwardTrace {
  batch: TraceBatch;
  state: 'consumed' | 'not_consumed';
  max_depth: number;
  has_more: boolean;
  orders: TraceOrder[];
  productions: TraceProduction[];
  other_uses: TraceOtherUse[];
}

export interface BackwardSource {
  line_id: string;
  line_name: string;
  qty: string;
  depth: number;
  batch: TraceBatch;
  via_production_id: string | null;
}

export interface BackwardTrace {
  order_id: string;
  branch_id: string;
  business_date: string;
  max_depth: number;
  has_more: boolean;
  sources: BackwardSource[];
}

const BATCH_SQL = `
  SELECT b.id, b.batch_no, b.expiry_date::text AS expiry_date, b.item_id,
         i.name AS item_name, b.is_blocked,
         (SELECT s.name FROM ${APP}.inv_stock_movements r
            JOIN ${APP}.pur_suppliers s ON s.id = r.supplier_id
           WHERE r.batch_id = b.id AND r.supplier_id IS NOT NULL
           ORDER BY r.server_received_at LIMIT 1) AS supplier_name
    FROM ${APP}.inv_batches b
    JOIN ${APP}.inv_items i ON i.id = b.item_id
   WHERE b.id = ?`;

/*
 * FR-QLT-005 - two-way trace built from the links that already exist:
 * stock movements carry the batch, POS lines point at the movements they
 * caused (pos_line_stock_movements) and production batches point at the
 * movements of their ingredients. Depth is capped at 5 (has_more says
 * there is more); rows of branches outside the caller's scope are dropped.
 */
@Injectable()
export class TraceService {
  constructor(private readonly database: DatabaseService) {}

  async batchInfo(db: Db, batchId: string): Promise<TraceBatch> {
    const rows = await rawRows<TraceBatch>(db, BATCH_SQL, [batchId]);

    if (rows.length === 0)
      throw notFound('BATCH_NOT_FOUND', 'Batch was not found.');

    return rows[0];
  }

  async forward(
    batchId: string,
    maxDepth: number,
    scope: DataScope,
    db?: Db,
  ): Promise<ForwardTrace> {
    const conn = db ?? this.database.getConnection();
    const batch = await this.batchInfo(conn, batchId);
    const orders: TraceOrder[] = [];
    const productions: TraceProduction[] = [];
    const otherUses: TraceOtherUse[] = [];
    const seen = new Set<string>();
    let hasMore = false;
    let frontier: string[] = [batchId];

    for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth += 1) {
      const next: string[] = [];

      for (const current of frontier) {
        if (seen.has(current)) continue;

        seen.add(current);

        const sc = scopeSql(scope, 'o.branch_id');
        const sold = await rawRows<TraceOrder>(
          conn,
          `SELECT o.id AS order_id, o.branch_id, o.business_date::text AS business_date,
                  o.daily_no, o.status, o.customer_id, l.id AS line_id,
                  l.name AS item_name, SUM(-m.qty_signed)::text AS qty,
                  ${depth}::int AS depth, m.batch_id AS via_batch_id
             FROM ${APP}.inv_stock_movements m
             JOIN ${APP}.pos_line_stock_movements p ON p.movement_id = m.id
             JOIN ${APP}.pos_order_lines l ON l.id = p.line_id
             JOIN ${APP}.pos_orders o ON o.id = l.order_id
            WHERE m.batch_id = ? AND m.qty_signed < 0
              AND NOT EXISTS (SELECT 1 FROM ${APP}.inv_stock_movements r
                               WHERE r.reversed_movement_id = m.id)${sc.sql}
            GROUP BY o.id, l.id, m.batch_id
            ORDER BY o.business_date, o.daily_no`,
          [current, ...sc.bindings],
        );

        orders.push(...sold);

        const made = await rawRows<{
          production_id: string;
          production_no: string;
          output_batch_id: string | null;
        }>(
          conn,
          `SELECT DISTINCT pb.id AS production_id, pb.production_no,
                  pb.inv_batch_id AS output_batch_id
             FROM ${APP}.inv_stock_movements m
             JOIN ${APP}.rcp_production_batches pb ON pb.id = m.source_ref_id
            WHERE m.batch_id = ? AND m.qty_signed < 0
              AND m.source_type = 'rcp_production'`,
          [current],
        );

        for (const p of made) {
          productions.push({ ...p, depth, from_batch_id: current });

          if (p.output_batch_id) {
            if (depth >= maxDepth) hasMore = true;
            else next.push(p.output_batch_id);
          }
        }

        const others = await rawRows<TraceOtherUse>(
          conn,
          `SELECT m.movement_type, m.source_type, SUM(-m.qty_signed)::text AS qty,
                  m.batch_id AS from_batch_id
             FROM ${APP}.inv_stock_movements m
            WHERE m.batch_id = ? AND m.qty_signed < 0
              AND m.source_type NOT IN ('pos_sale', 'rcp_production')
              AND m.movement_type IN ('issue', 'waste')
            GROUP BY m.movement_type, m.source_type, m.batch_id`,
          [current],
        );

        otherUses.push(...others);
      }

      frontier = next;
    }

    return {
      batch,
      state:
        orders.length + productions.length + otherUses.length > 0
          ? 'consumed'
          : 'not_consumed',
      max_depth: maxDepth,
      has_more: hasMore,
      orders,
      productions,
      other_uses: otherUses,
    };
  }

  async backward(
    orderId: string,
    lineId: string | undefined,
    maxDepth: number,
    scope: DataScope,
    db?: Db,
  ): Promise<BackwardTrace> {
    const conn = db ?? this.database.getConnection();
    const orders = await rawRows<{
      id: string;
      branch_id: string;
      business_date: string;
    }>(
      conn,
      `SELECT id, branch_id, business_date::text AS business_date FROM ${APP}.pos_orders WHERE id = ?`,
      [orderId],
    );

    if (orders.length === 0)
      throw notFound('ORDER_NOT_FOUND', 'Order was not found.');

    assertBranchInScope(scope, orders[0].branch_id);

    const lineFilter = lineId ? ' AND l.id = ?' : '';
    const sources: BackwardSource[] = [];
    let hasMore = false;

    const direct = await rawRows<{
      line_id: string;
      line_name: string;
      batch_id: string;
      qty: string;
    }>(
      conn,
      `SELECT l.id AS line_id, l.name AS line_name, m.batch_id, SUM(-m.qty_signed)::text AS qty
         FROM ${APP}.pos_order_lines l
         JOIN ${APP}.pos_line_stock_movements p ON p.line_id = l.id
         JOIN ${APP}.inv_stock_movements m ON m.id = p.movement_id
        WHERE l.order_id = ? AND m.batch_id IS NOT NULL${lineFilter}
          AND NOT EXISTS (SELECT 1 FROM ${APP}.inv_stock_movements r WHERE r.reversed_movement_id = m.id)
        GROUP BY l.id, l.name, m.batch_id`,
      lineId ? [orderId, lineId] : [orderId],
    );

    for (const d of direct) {
      let frontier: { batch_id: string; production_id: string | null }[] = [
        { batch_id: d.batch_id, production_id: null },
      ];
      const seen = new Set<string>();

      for (
        let depth = 1;
        depth <= maxDepth && frontier.length > 0;
        depth += 1
      ) {
        const next: { batch_id: string; production_id: string | null }[] = [];

        for (const f of frontier) {
          if (seen.has(f.batch_id)) continue;

          seen.add(f.batch_id);

          sources.push({
            line_id: d.line_id,
            line_name: d.line_name,
            qty: d.qty,
            depth,
            batch: await this.batchInfo(conn, f.batch_id),
            via_production_id: f.production_id,
          });

          /* a produced batch: walk to the batches of its ingredients */
          const prod = await rawRows<{ id: string }>(
            conn,
            `SELECT id FROM ${APP}.rcp_production_batches WHERE inv_batch_id = ?`,
            [f.batch_id],
          );

          for (const pb of prod) {
            const ingredients = await rawRows<{ batch_id: string }>(
              conn,
              `SELECT DISTINCT batch_id FROM ${APP}.inv_stock_movements
                WHERE source_type = 'rcp_production' AND source_ref_id = ?
                  AND qty_signed < 0 AND batch_id IS NOT NULL`,
              [pb.id],
            );

            for (const ing of ingredients) {
              if (depth >= maxDepth) hasMore = true;
              else next.push({ batch_id: ing.batch_id, production_id: pb.id });
            }
          }
        }

        frontier = next;
      }
    }

    return {
      order_id: orderId,
      branch_id: orders[0].branch_id,
      business_date: orders[0].business_date,
      max_depth: maxDepth,
      has_more: hasMore,
      sources,
    };
  }
}
