import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';

import type { UpdateInventorySettingsDto } from './dto/update-inventory-settings.dto';

import { InventorySettingsRepository } from './inventory-settings.repository';

import type {
  InventorySettings,
  UpdateInventorySettingsRecord,
} from './inventory-settings.types';

@Injectable()
export class InventorySettingsService {
  constructor(
    private readonly inventorySettingsRepository: InventorySettingsRepository,
  ) {}

  async getSettings(): Promise<InventorySettings> {
    const settings = await this.inventorySettingsRepository.find();

    /*
     * The row is created by the migration; missing means a broken DB.
     */
    if (!settings) {
      throw new InternalServerErrorException({
        code: 'INVENTORY_SETTINGS_MISSING',
        message: 'Inventory settings row is missing.',
      });
    }

    return settings;
  }

  async updateSettings(
    dto: UpdateInventorySettingsDto,
    actorUserId: string,
  ): Promise<InventorySettings> {
    const changes: UpdateInventorySettingsRecord = {};

    if (dto.allow_negative_stock !== undefined) {
      changes.allow_negative_stock = dto.allow_negative_stock;
    }

    if (dto.near_expiry_alert_days !== undefined) {
      changes.near_expiry_alert_days = dto.near_expiry_alert_days;
    }

    if (Object.keys(changes).length === 0) {
      throw new BadRequestException({
        code: 'NOTHING_TO_UPDATE',
        message: 'No changes were provided.',
      });
    }

    const updated = await this.inventorySettingsRepository.update(
      changes,
      actorUserId,
    );

    if (!updated) {
      return this.getSettings();
    }

    return updated;
  }
}
