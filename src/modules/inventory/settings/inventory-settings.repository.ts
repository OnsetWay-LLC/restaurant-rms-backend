import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';

import type {
  InventorySettings,
  UpdateInventorySettingsRecord,
} from './inventory-settings.types';

const APP_SCHEMA = 'app';
const TABLE_NAME = 'inv_settings';

@Injectable()
export class InventorySettingsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  find(): Promise<InventorySettings | undefined> {
    return this.databaseService
      .getConnection()<InventorySettings>(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id: 1 })
      .first();
  }

  async update(
    data: UpdateInventorySettingsRecord,
    actorUserId: string,
  ): Promise<InventorySettings | undefined> {
    const knex = this.databaseService.getConnection();

    const [row] = await knex(TABLE_NAME)
      .withSchema(APP_SCHEMA)
      .where({ id: 1 })
      .update({
        ...data,
        updated_at: knex.fn.now(),
        updated_by: actorUserId,
      })
      .returning<InventorySettings[]>('*');

    return row;
  }
}
