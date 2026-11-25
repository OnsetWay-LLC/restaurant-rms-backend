import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

const APP = 'app';

export interface ItemWeightRow {
  item_id: string;
  item_name: string | null;
  weight_per_base_unit: string;
  updated_at: Date;
}

function isForeignKeyViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23503'
  );
}

/*
 * FR-PUR-013 — the weight (kg) of one base unit of an item, used when a
 * landed cost is spread by weight.
 */
@Injectable()
export class ItemWeightsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async list(itemId?: string): Promise<ItemWeightRow[]> {
    const result = await this.db().raw<{ rows: ItemWeightRow[] }>(
      `SELECT w.item_id, i.name AS item_name,
              w.weight_per_base_unit::text AS weight_per_base_unit, w.updated_at
         FROM ${APP}.pur_item_weights w
         LEFT JOIN ${APP}.inv_items i ON i.id = w.item_id
        WHERE (?::uuid IS NULL OR w.item_id = ?::uuid)
        ORDER BY i.name ASC`,
      [itemId ?? null, itemId ?? null],
    );

    return result.rows;
  }

  async set(
    itemId: string,
    weight: number,
    actorUserId: string,
  ): Promise<ItemWeightRow[]> {
    if (!(weight > 0)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_WEIGHT',
        message: 'The weight must be greater than zero.',
      });
    }

    try {
      await this.db().raw(
        `INSERT INTO ${APP}.pur_item_weights (item_id, weight_per_base_unit, updated_by)
         VALUES (?, ?, ?)
         ON CONFLICT (item_id) DO UPDATE SET
           weight_per_base_unit = EXCLUDED.weight_per_base_unit,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
        [itemId, weight.toFixed(6), actorUserId],
      );
    } catch (error) {
      if (isForeignKeyViolation(error)) {
        throw new NotFoundException({
          code: 'ITEM_NOT_FOUND',
          message: 'The item does not exist.',
        });
      }

      throw error;
    }

    return this.list(itemId);
  }

  async remove(itemId: string): Promise<{ deleted: true }> {
    await this.db()('pur_item_weights')
      .withSchema(APP)
      .where({ item_id: itemId })
      .delete();

    return { deleted: true };
  }
}
