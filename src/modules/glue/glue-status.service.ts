import { Injectable, NotFoundException } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import {
  APP,
  GLUE_MODULE_LABELS,
  NUMBERING_WIRED,
  RULE_EVENTS_WIRED,
} from './glue.constants';

type Rows<T> = { rows: T[] };

/* Z1_GLUE: read-only health numbers of the wiring plus the branch cost-centre map. */
@Injectable()
export class GlueStatusService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private async count(sql: string): Promise<number> {
    try {
      const res = await this.db().raw<Rows<{ n: string }>>(sql);

      return Number(res.rows[0]?.n ?? 0);
    } catch {
      return -1; /* the source table does not exist in this installation */
    }
  }

  moduleCodes() {
    return GLUE_MODULE_LABELS;
  }

  async status() {
    const numbering = await this.db().raw<
      Rows<{ doc_type: string; wired: boolean }>
    >(
      `SELECT doc_type, wired FROM ${APP}.doc_numbering_settings WHERE doc_type = ANY(?) ORDER BY doc_type`,
      [NUMBERING_WIRED],
    );
    const enforce = await this.db()
      .raw<Rows<{ enforce_activation: boolean }>>(
        `SELECT enforce_activation FROM ${APP}.org_settings LIMIT 1`,
      )
      .catch(() => ({ rows: [] as { enforce_activation: boolean }[] }));

    const [ratingsPending, ccDrift, unpaid, noTable, kioskRefunds, heldTables] =
      await Promise.all([
        this.count(
          `SELECT count(*) AS n FROM ${APP}.dlvp_ratings WHERE rtg_synced_at IS NULL`,
        ),
        this.count(
          `SELECT count(*) AS n FROM (
           SELECT id FROM ${APP}.org_cost_centers EXCEPT SELECT id FROM ${APP}.acc_cost_centers
           UNION ALL
           SELECT id FROM ${APP}.acc_cost_centers EXCEPT SELECT id FROM ${APP}.org_cost_centers
         ) d`,
        ),
        this.count(
          `SELECT count(*) AS n FROM ${APP}.drc_orders
          WHERE status IN ('pending_payment','payment_failed') AND pos_order_id IS NULL`,
        ),
        this.count(
          `SELECT count(*) AS n FROM ${APP}.drc_reservations
          WHERE status = 'booked' AND table_id IS NULL AND starts_at >= now()`,
        ),
        /* X1_REMAINING: kiosk cards approved after the cancel that still need a refund */
        this.count(
          `SELECT count(*) AS n FROM ${APP}.qr_kiosk_orders
          WHERE refund_status IN ('pending','failed','manual_required')`,
        ),
        /* X1_REMAINING: tables a booked reservation holds right now (the POS hold rule applies to them) */
        this.count(
          `SELECT count(DISTINCT table_id) AS n FROM ${APP}.drc_reservations
          WHERE status = 'booked' AND table_id IS NOT NULL AND ends_at > now() AND starts_at < now() + interval '4 hours'`,
        ),
      ]);

    return {
      numbering: {
        wired_types: numbering.rows,
        expected: NUMBERING_WIRED.length,
      },
      enforce_activation: enforce.rows[0]?.enforce_activation ?? false,
      ratings_pending_sync: ratingsPending,
      cost_center_drift: ccDrift,
      unpaid_drc_orders: unpaid,
      reservations_without_table: noTable,
      kiosk_refunds_open: kioskRefunds,
      tables_with_booking_next_4h: heldTables,
      rule_events: RULE_EVENTS_WIRED,
    };
  }

  async resyncCostCenters(): Promise<{ repaired: number }> {
    const res = await this.db().raw<Rows<{ n: number }>>(
      `SELECT ${APP}.glue_resync_cost_centers() AS n`,
    );

    return { repaired: Number(res.rows[0]?.n ?? 0) };
  }

  async listBranchCostCenters() {
    const res = await this.db().raw<Rows<Record<string, unknown>>>(
      `SELECT g.branch_id, b.code AS branch_code, g.cost_center_id, c.code AS cost_center_code, c.name_ar AS cost_center_name_ar, c.name_en AS cost_center_name_en
         FROM ${APP}.glue_branch_cost_centers g
         JOIN ${APP}.branches b ON b.id = g.branch_id
         JOIN ${APP}.acc_cost_centers c ON c.id = g.cost_center_id
        ORDER BY b.code`,
    );

    return res.rows;
  }

  async setBranchCostCenter(
    branchId: string,
    costCenterId: string,
    userId: string,
  ) {
    const cc = await this.db().raw<Rows<{ id: string }>>(
      `SELECT id FROM ${APP}.acc_cost_centers WHERE id = ?`,
      [costCenterId],
    );

    if (cc.rows.length === 0) {
      throw new NotFoundException({
        code: 'COST_CENTER_NOT_FOUND',
        message: 'Cost centre not found',
      });
    }

    const br = await this.db().raw<Rows<{ id: string }>>(
      `SELECT id FROM ${APP}.branches WHERE id = ?`,
      [branchId],
    );

    if (br.rows.length === 0) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found',
      });
    }

    await this.db().raw(
      `INSERT INTO ${APP}.glue_branch_cost_centers (branch_id, cost_center_id, updated_by, updated_at) VALUES (?, ?, ?, now())
       ON CONFLICT (branch_id) DO UPDATE SET cost_center_id = EXCLUDED.cost_center_id, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [branchId, costCenterId, userId],
    );

    return { branch_id: branchId, cost_center_id: costCenterId };
  }

  async clearBranchCostCenter(branchId: string) {
    await this.db().raw(
      `DELETE FROM ${APP}.glue_branch_cost_centers WHERE branch_id = ?`,
      [branchId],
    );

    return { branch_id: branchId, cleared: true };
  }
}
