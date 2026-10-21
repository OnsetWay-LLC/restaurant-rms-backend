import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { normalizePhone } from '../../../common/validation/phone';

import { RestaurantRepository } from './restaurant.repository';

import type { UpdateRestaurantDto } from './dto/update-restaurant.dto';
import type { RestaurantProfile } from './restaurant.types';

@Injectable()
export class RestaurantService {
  constructor(private readonly restaurantRepository: RestaurantRepository) {}

  async getProfile(): Promise<RestaurantProfile> {
    const restaurant = await this.restaurantRepository.findProfile();

    if (!restaurant) {
      throw new NotFoundException({
        code: 'RESTAURANT_PROFILE_NOT_FOUND',
        message: 'Restaurant profile was not found.',
      });
    }

    return restaurant;
  }

  async updateProfile(
    updateRestaurantDto: UpdateRestaurantDto,
  ): Promise<RestaurantProfile> {
    const existingRestaurant = await this.restaurantRepository.findProfile();

    if (!existingRestaurant) {
      throw new NotFoundException({
        code: 'RESTAURANT_PROFILE_NOT_FOUND',
        message: 'Restaurant profile was not found.',
      });
    }

    /*
     * Build the update object explicitly.
     *
     * This avoids sending undefined values to the DB and gives us
     * one place to normalize incoming profile data.
     */
    const updateData: UpdateRestaurantDto = {};

    if (updateRestaurantDto.name !== undefined) {
      updateData.name = updateRestaurantDto.name.trim();
    }

    if (updateRestaurantDto.legal_name !== undefined) {
      updateData.legal_name =
        updateRestaurantDto.legal_name === null
          ? null
          : updateRestaurantDto.legal_name.trim();
    }

    if (updateRestaurantDto.email !== undefined) {
      updateData.email =
        updateRestaurantDto.email === null
          ? null
          : updateRestaurantDto.email.trim().toLowerCase();
    }

    if (updateRestaurantDto.phone !== undefined) {
      updateData.phone = normalizePhone(updateRestaurantDto.phone) ?? null;
    }

    if (updateRestaurantDto.commercial_registration_number !== undefined) {
      updateData.commercial_registration_number =
        updateRestaurantDto.commercial_registration_number === null
          ? null
          : updateRestaurantDto.commercial_registration_number.trim();
    }

    if (updateRestaurantDto.tax_number !== undefined) {
      updateData.tax_number =
        updateRestaurantDto.tax_number === null
          ? null
          : updateRestaurantDto.tax_number.trim();
    }

    if (updateRestaurantDto.country_code !== undefined) {
      updateData.country_code = updateRestaurantDto.country_code
        .trim()
        .toUpperCase();
    }

    if (updateRestaurantDto.currency_code !== undefined) {
      updateData.currency_code = updateRestaurantDto.currency_code
        .trim()
        .toUpperCase();

      /*
       * BR-GEN-06 — the ledger currency cannot change after the first
       * posted journal entry.
       */
      if (
        existingRestaurant.currency_code.toUpperCase() !==
          updateData.currency_code &&
        (await this.restaurantRepository.hasPostedJournalEntries())
      ) {
        throw new ConflictException({
          code: 'BASE_CURRENCY_LOCKED',
          message:
            'The restaurant currency cannot change after journal entries were posted.',
        });
      }
    }

    if (updateRestaurantDto.timezone !== undefined) {
      updateData.timezone = updateRestaurantDto.timezone.trim();
    }

    if (updateRestaurantDto.menu_languages !== undefined) {
      updateData.menu_languages = updateRestaurantDto.menu_languages;
    }

    if (Object.keys(updateData).length === 0) {
      throw new BadRequestException({
        code: 'RESTAURANT_UPDATE_EMPTY',
        message: 'At least one restaurant profile field must be provided.',
      });
    }

    const updatedRestaurant =
      await this.restaurantRepository.updateProfile(updateData);

    if (!updatedRestaurant) {
      throw new NotFoundException({
        code: 'RESTAURANT_PROFILE_NOT_FOUND',
        message: 'Restaurant profile was not found.',
      });
    }

    const oldPrimary = existingRestaurant.menu_languages?.[0];
    const newPrimary = updatedRestaurant.menu_languages?.[0];

    if (newPrimary && newPrimary !== oldPrimary) {
      await this.restaurantRepository.syncMenuPrimaryLanguage(newPrimary);
    }

    return updatedRestaurant;
  }
}
