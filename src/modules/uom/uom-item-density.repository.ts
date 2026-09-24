import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  CreateUomItemDensityRecord,
  UomItemDensity,
  UpdateUomItemDensityRecord,
} from './uom-item-density.types';

type DensityTable = Knex.CompositeTableType<
  UomItemDensity,
  CreateUomItemDensityRecord,
  UpdateUomItemDensityRecord
>;

type DatabaseConnection = Knex | Knex.Transaction;

interface IdRow {
  id: string;
}

interface UnitCategoryIdRow {
  id: string;
  category_id: string;
}

interface CategoryCodeRow {
  id: string;
  code: string;
}

interface InventoryItemBaseRow {
  id: string;
  base_uom_id: string;
}

interface UnitIdRow {
  id: string;
}

interface StockMovementUsageRow {
  id: string;
  item_id: string;
  uom_entered_id: string;
  server_received_at: Date;
}

@Injectable()
export class UomItemDensityRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  async itemExists(itemId: string): Promise<boolean> {
    const knex = this.databaseService.getConnection();

    const row = await knex<IdRow>('inv_items')
      .withSchema('app')
      .select('id')
      .where({
        id: itemId,
      })
      .first();

    return row !== undefined;
  }

  findCurrent(itemId: string): Promise<UomItemDensity | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<DensityTable>('uom_item_densities')
      .withSchema('app')
      .where({
        item_id: itemId,
      })
      .whereNull('effective_to')
      .first();
  }

  async getUnitCategoryCode(unitId: string): Promise<string | undefined> {
    const knex = this.databaseService.getConnection();

    return this.getUnitCategoryCodeWithConnection(knex, unitId);
  }

  async hasHistoricalDensityUsage(density: UomItemDensity): Promise<boolean> {
    const knex = this.databaseService.getConnection();

    const movementTableExists = await knex.schema
      .withSchema('app')
      .hasTable('inv_stock_movement');

    if (!movementTableExists) {
      return false;
    }

    return this.densityUsageExists(knex, density);
  }

  async saveDensity(
    itemId: string,
    data: {
      density_value: number;

      mass_unit_id: string;

      volume_unit_id: string;

      source: 'manual' | 'lab_measured' | 'supplier_provided';
    },
  ): Promise<{
    density: UomItemDensity;
    createdNewVersion: boolean;
  }> {
    const knex = this.databaseService.getConnection();

    return knex.transaction(async (trx) => {
      const now = new Date();

      const current = await trx<DensityTable>('uom_item_densities')
        .withSchema('app')
        .where({
          item_id: itemId,
        })
        .whereNull('effective_to')
        .forUpdate()
        .first();

      /*
       * First density definition.
       */
      if (!current) {
        const [created] = await trx<DensityTable>('uom_item_densities')
          .withSchema('app')
          .insert({
            item_id: itemId,

            density_value: data.density_value,

            mass_unit_id: data.mass_unit_id,

            volume_unit_id: data.volume_unit_id,

            source: data.source,

            effective_from: now,
          })
          .returning('*');

        if (!created) {
          throw new Error('Failed to create item density.');
        }

        return {
          density: created,
          createdNewVersion: false,
        };
      }

      /*
       * Stock Movement module is not
       * implemented yet.
       *
       * Once the table exists,
       * historical protection starts
       * automatically.
       */
      const movementTableExists = await trx.schema
        .withSchema('app')
        .hasTable('inv_stock_movement');

      let used = false;

      if (movementTableExists) {
        used = await this.densityUsageExists(trx, current);
      }

      /*
       * Never used:
       * update current version.
       */
      if (!used) {
        const [updated] = await trx<DensityTable>('uom_item_densities')
          .withSchema('app')
          .where({
            id: current.id,
          })
          .update({
            density_value: data.density_value,

            mass_unit_id: data.mass_unit_id,

            volume_unit_id: data.volume_unit_id,

            source: data.source,

            updated_at: now,
          })
          .returning('*');

        if (!updated) {
          throw new Error('Failed to update item density.');
        }

        return {
          density: updated,
          createdNewVersion: false,
        };
      }

      /*
       * Historically used:
       * close old version.
       */
      await trx<DensityTable>('uom_item_densities')
        .withSchema('app')
        .where({
          id: current.id,
        })
        .whereNull('effective_to')
        .update({
          effective_to: now,

          updated_at: now,
        });

      /*
       * Create new current version.
       */
      const [created] = await trx<DensityTable>('uom_item_densities')
        .withSchema('app')
        .insert({
          item_id: itemId,

          density_value: data.density_value,

          mass_unit_id: data.mass_unit_id,

          volume_unit_id: data.volume_unit_id,

          source: data.source,

          effective_from: now,

          effective_to: null,
        })
        .returning('*');

      if (!created) {
        throw new Error('Failed to create density revision.');
      }

      return {
        density: created,
        createdNewVersion: true,
      };
    });
  }

  private async getUnitCategoryCodeWithConnection(
    connection: DatabaseConnection,
    unitId: string,
  ): Promise<string | undefined> {
    const unit = await connection<UnitCategoryIdRow>('uom_units')
      .withSchema('app')
      .select('id', 'category_id')
      .where({
        id: unitId,
      })
      .first();

    if (!unit) {
      return undefined;
    }

    const category = await connection<CategoryCodeRow>('uom_categories')
      .withSchema('app')
      .select('id', 'code')
      .where({
        id: unit.category_id,
      })
      .first();

    return category?.code;
  }

  private async densityUsageExists(
    connection: DatabaseConnection,
    density: UomItemDensity,
  ): Promise<boolean> {
    /*
     * Get item's current base UOM.
     */
    const item = await connection<InventoryItemBaseRow>('inv_items')
      .withSchema('app')
      .select('id', 'base_uom_id')
      .where({
        id: density.item_id,
      })
      .first();

    if (!item) {
      return false;
    }

    /*
     * Get base UOM category.
     */
    const baseCategoryCode = await this.getUnitCategoryCodeWithConnection(
      connection,
      item.base_uom_id,
    );

    if (baseCategoryCode !== 'WEIGHT' && baseCategoryCode !== 'VOLUME') {
      return false;
    }

    /*
     * Density only applies between
     * WEIGHT <-> VOLUME.
     *
     * If base = WEIGHT,
     * entered movement must be VOLUME.
     *
     * If base = VOLUME,
     * entered movement must be WEIGHT.
     */
    const oppositeCategoryCode =
      baseCategoryCode === 'WEIGHT' ? 'VOLUME' : 'WEIGHT';

    const oppositeCategory = await connection<CategoryCodeRow>('uom_categories')
      .withSchema('app')
      .select('id', 'code')
      .where({
        code: oppositeCategoryCode,
      })
      .first();

    if (!oppositeCategory) {
      return false;
    }

    /*
     * Get all units belonging to the
     * opposite category.
     */
    const oppositeUnits = await connection<UnitIdRow>('uom_units')
      .withSchema('app')
      .select('id')
      .where('category_id', oppositeCategory.id);

    const oppositeUnitIds = oppositeUnits.map((unit) => unit.id);

    if (oppositeUnitIds.length === 0) {
      return false;
    }

    /*
     * Search for a movement that used
     * cross-category conversion during
     * this density version's validity.
     */
    let movementQuery = connection<StockMovementUsageRow>('inv_stock_movement')
      .withSchema('app')
      .select('id', 'item_id', 'uom_entered_id', 'server_received_at')
      .where({
        item_id: density.item_id,
      })
      .whereIn('uom_entered_id', oppositeUnitIds)
      .where('server_received_at', '>=', density.effective_from);

    if (density.effective_to) {
      movementQuery = movementQuery.where(
        'server_received_at',
        '<',
        density.effective_to,
      );
    }

    const movement = await movementQuery.first();

    return movement !== undefined;
  }
}
