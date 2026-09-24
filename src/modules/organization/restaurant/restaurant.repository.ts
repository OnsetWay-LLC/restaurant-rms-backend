import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';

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
}
