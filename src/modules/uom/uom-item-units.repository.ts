import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  CreateUomItemUnitRecord,
  SetUomItemDefaultUnits,
  UomItemUnit,
  UpdateUomItemUnitRecord,
} from './uom-item-units.types';

type UomItemUnitTable = Knex.CompositeTableType<
  UomItemUnit,
  CreateUomItemUnitRecord,
  UpdateUomItemUnitRecord
>;

interface IdRow {
  id: string;
}

interface StockMovementRow {
  id: string;
  item_id: string;
  uom_entered_id: string;
  server_received_at: Date;
}

export class UomConcurrentRevisionError extends Error {
  constructor() {
    super('Concurrent UOM revision conflict.');
    this.name = 'UomConcurrentRevisionError';
  }
}

@Injectable()
export class UomItemUnitsRepository {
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

  /*
   * FR-UOM-003 — BASE_UNIT_LOCKED_HAS_MOVEMENTS:
   * true when the item has at least one stock movement.
   */
  async itemHasStockMovements(itemId: string): Promise<boolean> {
    const knex = this.databaseService.getConnection();

    const row = await knex<StockMovementRow>('inv_stock_movements')
      .withSchema('app')
      .select('id')
      .where({
        item_id: itemId,
      })
      .first();

    return row !== undefined;
  }

  findCurrentBaseByItem(itemId: string): Promise<UomItemUnit | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<UomItemUnitTable>('uom_item_units')
      .withSchema('app')
      .where({
        item_id: itemId,
      })
      .whereNull('effective_to')
      .whereRaw(`'base' = ANY(roles)`)
      .first();
  }

  findCurrentByItemAndUnit(
    itemId: string,
    unitId: string,
  ): Promise<UomItemUnit | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<UomItemUnitTable>('uom_item_units')
      .withSchema('app')
      .where({
        item_id: itemId,
        unit_id: unitId,
      })
      .whereNull('effective_to')
      .first();
  }

  findCurrentById(
    itemId: string,
    linkId: string,
  ): Promise<UomItemUnit | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<UomItemUnitTable>('uom_item_units')
      .withSchema('app')
      .where({
        id: linkId,
        item_id: itemId,
      })
      .whereNull('effective_to')
      .first();
  }

  findAnyVersionById(
    itemId: string,
    linkId: string,
  ): Promise<UomItemUnit | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<UomItemUnitTable>('uom_item_units')
      .withSchema('app')
      .where({
        id: linkId,
        item_id: itemId,
      })
      .first();
  }

  findCurrentByItem(
    itemId: string,
    limit: number,
    offset: number,
  ): Promise<UomItemUnit[]> {
    const knex = this.databaseService.getConnection();

    return knex<UomItemUnitTable>('uom_item_units')
      .withSchema('app')
      .where({
        item_id: itemId,
      })
      .whereNull('effective_to')
      .orderBy('level_order', 'asc')
      .orderBy('created_at', 'asc')
      .limit(limit)
      .offset(offset);
  }

  findAllCurrentByItem(itemId: string): Promise<UomItemUnit[]> {
    const knex = this.databaseService.getConnection();

    return knex<UomItemUnitTable>('uom_item_units')
      .withSchema('app')
      .where({
        item_id: itemId,
      })
      .whereNull('effective_to')
      .orderBy('level_order', 'asc')
      .orderBy('created_at', 'asc');
  }

  findHierarchy(itemId: string): Promise<UomItemUnit[]> {
    const knex = this.databaseService.getConnection();

    return knex<UomItemUnitTable>('uom_item_units')
      .withSchema('app')
      .where({
        item_id: itemId,
      })
      .whereNull('effective_to')
      .orderBy('level_order', 'asc')
      .orderBy('created_at', 'asc');
  }

  async hasCurrentChildren(itemId: string, linkId: string): Promise<boolean> {
    const knex = this.databaseService.getConnection();

    const row = await knex<UomItemUnitTable>('uom_item_units')
      .withSchema('app')
      .where({
        item_id: itemId,
        parent_item_unit_id: linkId,
      })
      .whereNull('effective_to')
      .first();

    return row !== undefined;
  }

  async countCurrentByItem(itemId: string): Promise<number> {
    const knex = this.databaseService.getConnection();

    const result = await knex<UomItemUnitTable>('uom_item_units')
      .withSchema('app')
      .where({
        item_id: itemId,
      })
      .whereNull('effective_to')
      .count<{ count: string }[]>('* as count')
      .first();

    return Number(result?.count ?? 0);
  }

  async createItemUnit(data: CreateUomItemUnitRecord): Promise<UomItemUnit> {
    const knex = this.databaseService.getConnection();

    const [created] = await knex<UomItemUnitTable>('uom_item_units')
      .withSchema('app')
      .insert(data)
      .returning('*');

    if (!created) {
      throw new Error('Failed to create item UOM link.');
    }

    return created;
  }

  async setBaseUnit(itemId: string, unitId: string): Promise<UomItemUnit> {
    const knex = this.databaseService.getConnection();

    return knex.transaction(async (trx) => {
      const existingBase = await trx<UomItemUnitTable>('uom_item_units')
        .withSchema('app')
        .where({
          item_id: itemId,
        })
        .whereNull('effective_to')
        .whereRaw(`'base' = ANY(roles)`)
        .first();

      if (existingBase) {
        if (existingBase.unit_id === unitId) {
          await trx('inv_items')
            .withSchema('app')
            .where({
              id: itemId,
            })
            .update({
              base_uom_id: unitId,
              updated_at: new Date(),
            });

          return existingBase;
        }

        const [updatedBase] = await trx<UomItemUnitTable>('uom_item_units')
          .withSchema('app')
          .where({
            id: existingBase.id,
          })
          .update({
            unit_id: unitId,
            roles: ['base'],

            parent_item_unit_id: null,

            level_order: 0,

            factor_to_parent: 1,
            factor_to_base: 1,

            is_active: true,

            updated_at: new Date(),
          })
          .returning('*');

        if (!updatedBase) {
          throw new Error('Failed to update item base unit.');
        }

        await trx('inv_items')
          .withSchema('app')
          .where({
            id: itemId,
          })
          .update({
            base_uom_id: unitId,
            updated_at: new Date(),
          });

        return updatedBase;
      }

      const [createdBase] = await trx<UomItemUnitTable>('uom_item_units')
        .withSchema('app')
        .insert({
          item_id: itemId,
          unit_id: unitId,
          roles: ['base'],
          factor_to_base: 1,
        })
        .returning('*');

      if (!createdBase) {
        throw new Error('Failed to create item base unit.');
      }

      await trx('inv_items')
        .withSchema('app')
        .where({
          id: itemId,
        })
        .update({
          base_uom_id: unitId,
          updated_at: new Date(),
        });

      return createdBase;
    });
  }

  async setDefaultUnits(
    itemId: string,
    values: SetUomItemDefaultUnits,
  ): Promise<void> {
    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      const links = await trx<UomItemUnitTable>('uom_item_units')
        .withSchema('app')
        .where({
          item_id: itemId,
        })
        .whereNull('effective_to');

      const changes: Array<{
        role: 'purchase' | 'issue' | 'sale';

        provided: boolean;

        unitId: string | null | undefined;
      }> = [
        {
          role: 'purchase',

          provided: Object.prototype.hasOwnProperty.call(
            values,
            'purchase_unit_id',
          ),

          unitId: values.purchase_unit_id,
        },
        {
          role: 'issue',

          provided: Object.prototype.hasOwnProperty.call(
            values,
            'issue_unit_id',
          ),

          unitId: values.issue_unit_id,
        },
        {
          role: 'sale',

          provided: Object.prototype.hasOwnProperty.call(
            values,
            'sale_unit_id',
          ),

          unitId: values.sale_unit_id,
        },
      ];

      for (const change of changes) {
        if (!change.provided) {
          continue;
        }

        for (const link of links) {
          const newRoles = link.roles.filter((role) => role !== change.role);

          if (
            change.unitId !== null &&
            change.unitId !== undefined &&
            link.unit_id === change.unitId
          ) {
            newRoles.push(change.role);
          }

          const changed =
            newRoles.length !== link.roles.length ||
            newRoles.some((role, index) => role !== link.roles[index]);

          if (!changed) {
            continue;
          }

          await trx<UomItemUnitTable>('uom_item_units')
            .withSchema('app')
            .where({
              id: link.id,
            })
            .update({
              roles: newRoles,
              updated_at: new Date(),
            });
        }
      }
    });
  }

  findHistory(
    itemId: string,
    unitId: string,
    limit: number,
    offset: number,
  ): Promise<UomItemUnit[]> {
    const knex = this.databaseService.getConnection();

    return knex<UomItemUnitTable>('uom_item_units')
      .withSchema('app')
      .where({
        item_id: itemId,
        unit_id: unitId,
      })
      .orderBy('effective_from', 'desc')
      .limit(limit)
      .offset(offset);
  }

  async countHistory(itemId: string, unitId: string): Promise<number> {
    const knex = this.databaseService.getConnection();

    const result = await knex<UomItemUnitTable>('uom_item_units')
      .withSchema('app')
      .where({
        item_id: itemId,
        unit_id: unitId,
      })
      .count<{ count: string }[]>('* as count')
      .first();

    return Number(result?.count ?? 0);
  }

  async reviseFactor(
    itemId: string,
    unitLinkId: string,
    newFactor: number,
    reason: string,
  ): Promise<{
    item: UomItemUnit;
    createdNewVersion: boolean;
  }> {
    const knex = this.databaseService.getConnection();

    return knex.transaction(async (trx) => {
      const now = new Date();

      /*
       * Lock current version.
       *
       * If another revision wins first,
       * this query returns nothing after
       * the lock is released.
       */
      const current = await trx<UomItemUnitTable>('uom_item_units')
        .withSchema('app')
        .where({
          id: unitLinkId,
          item_id: itemId,
        })
        .whereNull('effective_to')
        .forUpdate()
        .first();

      if (!current) {
        throw new UomConcurrentRevisionError();
      }

      /*
       * Real usage check against the INV stock ledger.
       */
      const movementTableExists = await trx.schema
        .withSchema('app')
        .hasTable('inv_stock_movements');

      const hasUsage = async (link: UomItemUnit): Promise<boolean> => {
        if (!movementTableExists) {
          return false;
        }

        let query = trx<StockMovementRow>('inv_stock_movements')
          .withSchema('app')
          .select('id')
          .where({
            item_id: link.item_id,
            uom_entered_id: link.unit_id,
          })
          .where('server_received_at', '>=', link.effective_from);

        if (link.effective_to) {
          query = query.where('server_received_at', '<', link.effective_to);
        }

        const movement = await query.first();

        return movement !== undefined;
      };

      /*
       * For direct alternative:
       * newFactor means factor_to_base.
       *
       * For compound alternative:
       * newFactor means factor_to_parent,
       * and factor_to_base is recalculated.
       */
      const calculateFactor = async (
        link: UomItemUnit,
        factor: number,
      ): Promise<{
        factorToParent: number;
        factorToBase: number;
      }> => {
        if (link.parent_item_unit_id) {
          const parent = await trx<UomItemUnitTable>('uom_item_units')
            .withSchema('app')
            .where({
              id: link.parent_item_unit_id,
            })
            .first();

          if (!parent) {
            throw new Error('Parent UOM link was not found.');
          }

          return {
            factorToParent: factor,

            factorToBase: Number(parent.factor_to_base) * factor,
          };
        }

        return {
          factorToParent: Number(link.factor_to_parent),

          factorToBase: factor,
        };
      };

      const { factorToParent, factorToBase } = await calculateFactor(
        current,
        newFactor,
      );

      const currentUsed = await hasUsage(current);

      let newCurrent: UomItemUnit;

      let createdNewVersion = false;

      /*
       * Never used:
       * safe to update same row.
       */
      if (!currentUsed) {
        const [updated] = await trx<UomItemUnitTable>('uom_item_units')
          .withSchema('app')
          .where({
            id: current.id,
          })
          .update({
            factor_to_parent: factorToParent,

            factor_to_base: factorToBase,

            revision_reason: reason,

            updated_at: now,
          })
          .returning('*');

        if (!updated) {
          throw new Error('Failed to update UOM factor.');
        }

        newCurrent = updated;
      } else {
        /*
         * Used historically:
         * close old row, create new row.
         */
        await trx<UomItemUnitTable>('uom_item_units')
          .withSchema('app')
          .where({
            id: current.id,
          })
          .whereNull('effective_to')
          .update({
            effective_to: now,
            updated_at: now,
          });

        try {
          const [created] = await trx<UomItemUnitTable>('uom_item_units')
            .withSchema('app')
            .insert({
              item_id: current.item_id,

              unit_id: current.unit_id,

              roles: current.roles,

              parent_item_unit_id: current.parent_item_unit_id,

              level_order: current.level_order,

              factor_to_parent: factorToParent,

              factor_to_base: factorToBase,

              decimal_places_override: current.decimal_places_override,

              show_dual_display: current.show_dual_display,

              dual_display_unit_id: current.dual_display_unit_id,

              effective_from: now,

              effective_to: null,

              revision_reason: reason,

              is_active: current.is_active,

              created_by: current.created_by,

              updated_by: current.updated_by,
            })
            .returning('*');

          if (!created) {
            throw new Error('Failed to create UOM factor revision.');
          }

          newCurrent = created;

          createdNewVersion = true;
        } catch (error: unknown) {
          if (
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            (
              error as {
                code?: unknown;
              }
            ).code === '23505'
          ) {
            throw new UomConcurrentRevisionError();
          }

          throw error;
        }
      }

      /*
       * Recalculate dependent
       * compound levels.
       */
      const recalculateChildren = async (
        oldParentId: string,
        newParentId: string,
        parentFactorToBase: number,
      ): Promise<void> => {
        const children = await trx<UomItemUnitTable>('uom_item_units')
          .withSchema('app')
          .where({
            item_id: itemId,

            parent_item_unit_id: oldParentId,
          })
          .whereNull('effective_to');

        for (const child of children) {
          const newChildFactor =
            parentFactorToBase * Number(child.factor_to_parent);

          const childUsed = await hasUsage(child);

          /*
           * Child not used:
           * update same row.
           */
          if (!childUsed) {
            await trx<UomItemUnitTable>('uom_item_units')
              .withSchema('app')
              .where({
                id: child.id,
              })
              .update({
                parent_item_unit_id: newParentId,

                factor_to_base: newChildFactor,

                updated_at: now,
              });

            await recalculateChildren(child.id, child.id, newChildFactor);

            continue;
          }

          /*
           * Used child:
           * create future version.
           */
          await trx<UomItemUnitTable>('uom_item_units')
            .withSchema('app')
            .where({
              id: child.id,
            })
            .whereNull('effective_to')
            .update({
              effective_to: now,
              updated_at: now,
            });

          const [newChild] = await trx<UomItemUnitTable>('uom_item_units')
            .withSchema('app')
            .insert({
              item_id: child.item_id,

              unit_id: child.unit_id,

              roles: child.roles,

              parent_item_unit_id: newParentId,

              level_order: child.level_order,

              factor_to_parent: Number(child.factor_to_parent),

              factor_to_base: newChildFactor,

              decimal_places_override: child.decimal_places_override,

              show_dual_display: child.show_dual_display,

              dual_display_unit_id: child.dual_display_unit_id,

              effective_from: now,

              effective_to: null,

              revision_reason: reason,

              is_active: child.is_active,

              created_by: child.created_by,

              updated_by: child.updated_by,
            })
            .returning('*');

          if (!newChild) {
            throw new Error('Failed to revise dependent UOM level.');
          }

          await recalculateChildren(child.id, newChild.id, newChildFactor);
        }
      };

      await recalculateChildren(
        current.id,
        newCurrent.id,
        Number(newCurrent.factor_to_base),
      );

      return {
        item: newCurrent,
        createdNewVersion,
      };
    });
  }
  async updateDisplaySettings(
    itemId: string,
    unitLinkId: string,
    data: {
      show_dual_display: boolean;
      dual_display_unit_id: string | null;
    },
  ): Promise<UomItemUnit | undefined> {
    const knex = this.databaseService.getConnection();

    const [updated] = await knex<UomItemUnitTable>('uom_item_units')
      .withSchema('app')
      .where({
        id: unitLinkId,
        item_id: itemId,
      })
      .whereNull('effective_to')
      .update({
        show_dual_display: data.show_dual_display,

        dual_display_unit_id: data.dual_display_unit_id,

        updated_at: new Date(),
      })
      .returning('*');

    return updated;
  }
}
