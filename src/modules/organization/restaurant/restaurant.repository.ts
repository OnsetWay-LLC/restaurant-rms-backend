import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { MenuLocaleService } from '../../menu/menu-locale.service';

import type { UpdateRestaurantDto } from './dto/update-restaurant.dto';
import type { RestaurantProfile } from './restaurant.types';

@Injectable()
export class RestaurantRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  async findProfile(): Promise<RestaurantProfile | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<RestaurantProfile>('restaurant_profile')
      .withSchema('app')
      .first();
  }

  async updateProfile(
    updateData: UpdateRestaurantDto,
  ): Promise<RestaurantProfile | undefined> {
    const knex = this.databaseService.getConnection();

    const [updatedRestaurant] = await knex<RestaurantProfile>(
      'restaurant_profile',
    )
      .withSchema('app')
      .update({
        ...updateData,
        updated_at: new Date(),
      })
      .returning('*');

    return updatedRestaurant;
  }

  /*
   * BR-GEN-06 — the base currency is locked after the first posting.
   */
  async hasPostedJournalEntries(): Promise<boolean> {
    const row: unknown = await this.databaseService
      .getConnection()
      .from('app.acc_journal_entries')
      .select('id')
      .whereIn('status', ['posted', 'reversed'])
      .first();

    return Boolean(row);
  }

  /*
   * 0.1 — the display name follows the new first menu language.
   */
  syncMenuPrimaryLanguage(primary: string): Promise<void> {
    return MenuLocaleService.syncPrimaryLanguage(
      this.databaseService.getConnection(),
      primary,
    );
  }
}
