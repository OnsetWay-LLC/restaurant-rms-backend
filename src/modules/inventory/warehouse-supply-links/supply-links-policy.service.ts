import {
  Injectable,
  OnApplicationBootstrap,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

const APP_SCHEMA = 'app';

export type SupplyLinkMode = 'automatic' | 'manual';

/*
 * Pending_Changes D — supply links decide who may send stock to whom.
 *
 * - Automatic mode (default) keeps these links (origin = 'auto'):
 *     any supplier  → every parent warehouse
 *     every parent  → every branch (child) warehouse
 *     every child   → every parent warehouse (returns)
 *   No automatic link between two warehouses of the same branch, nor
 *   between two parents. System (in-transit / scrap) and archived
 *   warehouses are left out.
 * - Owner links (origin = 'manual') are never touched by the sync.
 * - An automatic link the owner "deletes" is kept inactive, so the
 *   sync does not bring it back.
 *
 * Used by warehouses (sync on create / archive), transfers (D10) and
 * supplier receipts (D7). Depends on the database only.
 */
@Injectable()
export class SupplyLinksPolicyService implements OnApplicationBootstrap {
  constructor(private readonly databaseService: DatabaseService) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.knex.transaction(async (trx) => {
        await this.syncIfAutomatic(trx);
      });
    } catch {
      /*
       * Before the migration ran the columns do not exist yet; the
       * next warehouse change or mode switch syncs again.
       */
    }
  }

  async getMode(db?: Knex | Knex.Transaction): Promise<SupplyLinkMode> {
    const row = await (db ?? this.knex)('inv_settings')
      .withSchema(APP_SCHEMA)
      .select('supply_link_mode')
      .where({ id: 1 })
      .first<{ supply_link_mode: SupplyLinkMode } | undefined>();

    return row?.supply_link_mode ?? 'automatic';
  }

  async syncIfAutomatic(trx: Knex.Transaction): Promise<void> {
    if ((await this.getMode(trx)) === 'automatic') {
      await this.sync(trx);
    }
  }

  /*
   * Brings the automatic links in line with the current warehouses.
   */
  async sync(trx: Knex.Transaction): Promise<void> {
    await trx.raw(`SELECT pg_advisory_xact_lock(hashtext('supply_link_sync'))`);

    const desired = `
      WITH wh AS (
        SELECT id, warehouse_type
        FROM ${APP_SCHEMA}.warehouses
        WHERE archived_at IS NULL AND is_system = false
      ),
      desired AS (
        SELECT 'supplier'::text AS source_type, NULL::uuid AS src, p.id AS dst
        FROM wh p WHERE p.warehouse_type IN ('parent', 'store')
        UNION ALL
        SELECT 'warehouse', p.id, c.id
        FROM wh p CROSS JOIN wh c
        WHERE p.warehouse_type = 'parent' AND c.warehouse_type = 'child'
        UNION ALL
        SELECT 'warehouse', c.id, p.id
        FROM wh c CROSS JOIN wh p
        WHERE c.warehouse_type = 'child' AND p.warehouse_type = 'parent'
      )`;

    const sameLink = `
      l.target_warehouse_id = d.dst
      AND l.source_type = d.source_type
      AND (
        (d.source_type = 'supplier' AND l.source_supplier_id IS NULL)
        OR l.source_warehouse_id = d.src
      )`;

    await trx.raw(`
      ${desired}
      DELETE FROM ${APP_SCHEMA}.warehouse_supply_links l
      WHERE l.origin = 'auto'
        AND NOT EXISTS (SELECT 1 FROM desired d WHERE ${sameLink})
    `);

    await trx.raw(`
      ${desired}
      INSERT INTO ${APP_SCHEMA}.warehouse_supply_links
        (id, source_type, source_warehouse_id, source_supplier_id,
         target_warehouse_id, priority, is_active, origin)
      SELECT gen_random_uuid(), d.source_type, d.src, NULL, d.dst, 1, true, 'auto'
      FROM desired d
      WHERE NOT EXISTS (
        SELECT 1 FROM ${APP_SCHEMA}.warehouse_supply_links l WHERE ${sameLink}
      )
    `);
  }

  /*
   * An archived warehouse leaves every link (automatic and manual).
   */
  async removeWarehouseLinks(
    trx: Knex.Transaction,
    warehouseId: string,
  ): Promise<void> {
    await trx('warehouse_supply_links')
      .withSchema(APP_SCHEMA)
      .where({ source_warehouse_id: warehouseId })
      .orWhere({ target_warehouse_id: warehouseId })
      .del();
  }

  async hasWarehouseLink(
    sourceWarehouseId: string,
    targetWarehouseId: string,
    db?: Knex | Knex.Transaction,
  ): Promise<boolean> {
    const row = await (db ?? this.knex)('warehouse_supply_links')
      .withSchema(APP_SCHEMA)
      .select('id')
      .where({
        source_type: 'warehouse',
        source_warehouse_id: sourceWarehouseId,
        target_warehouse_id: targetWarehouseId,
        is_active: true,
      })
      .first<{ id: string } | undefined>();

    return row !== undefined;
  }

  async hasSupplierLink(
    supplierId: string,
    targetWarehouseId: string,
    db?: Knex | Knex.Transaction,
  ): Promise<boolean> {
    const row = await (db ?? this.knex)('warehouse_supply_links')
      .withSchema(APP_SCHEMA)
      .select('id')
      .where({
        source_type: 'supplier',
        target_warehouse_id: targetWarehouseId,
        is_active: true,
      })
      .where((builder) => {
        void builder
          .whereNull('source_supplier_id')
          .orWhere('source_supplier_id', supplierId);
      })
      .first<{ id: string } | undefined>();

    return row !== undefined;
  }

  /*
   * D10 — a transfer needs an active link from source to destination.
   */
  async assertWarehouseLink(
    sourceWarehouseId: string,
    targetWarehouseId: string,
    db?: Knex | Knex.Transaction,
  ): Promise<void> {
    if (
      !(await this.hasWarehouseLink(sourceWarehouseId, targetWarehouseId, db))
    ) {
      throw new UnprocessableEntityException({
        code: 'SUPPLY_LINK_REQUIRED',
        message:
          'There is no supply link from the source warehouse to the destination warehouse.',
        source_warehouse_id: sourceWarehouseId,
        target_warehouse_id: targetWarehouseId,
      });
    }
  }

  /*
   * D7 — a receipt from a supplier needs a link from that supplier (or
   * "any supplier") to the receiving warehouse.
   */
  async assertSupplierLink(
    supplierId: string,
    targetWarehouseId: string,
    db?: Knex | Knex.Transaction,
  ): Promise<void> {
    if (!(await this.hasSupplierLink(supplierId, targetWarehouseId, db))) {
      throw new UnprocessableEntityException({
        code: 'SUPPLY_LINK_REQUIRED',
        message:
          'This warehouse has no supply link from this supplier. Receive into a warehouse linked to the supplier.',
        supplier_id: supplierId,
        target_warehouse_id: targetWarehouseId,
      });
    }
  }
}
