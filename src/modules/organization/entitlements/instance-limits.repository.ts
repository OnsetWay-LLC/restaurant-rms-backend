import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../../database/database.service';
import type { Knex } from 'knex';

export interface InstanceLimits {
  id: string;
  restaurant_profile_id: string;
  users_limit: number;
  branches_limit: number;
  warehouses_limit: number;
  last_synced_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

@Injectable()
export class InstanceLimitsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  findByRestaurantProfileId(
    restaurantProfileId: string,
  ): Promise<InstanceLimits | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<InstanceLimits>('instance_limits')
      .withSchema('app')
      .where({
        restaurant_profile_id: restaurantProfileId,
      })
      .first();
  }

  findByRestaurantProfileIdForUpdate(
    restaurantProfileId: string,
    trx: Knex.Transaction,
  ): Promise<InstanceLimits | undefined> {
    return trx<InstanceLimits>('instance_limits')
      .withSchema('app')
      .where({
        restaurant_profile_id: restaurantProfileId,
      })
      .forUpdate()
      .first();
  }
}
