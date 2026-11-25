import { Injectable, NotFoundException } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { APP } from '../map.constants';
import type { MapSettingsRow } from '../map.types';

export type MapSettingsPatch = Partial<
  Omit<
    MapSettingsRow,
    'id' | 'updated_by' | 'updated_at' | 'detour_factor' | 'avg_speed_kmh'
  >
> & { detour_factor?: number | string; avg_speed_kmh?: number | string };

/*
 * map_settings holds exactly one row (id = 1, created by the migration):
 * providers, quotas, cache days, tracking cadence, retention, POD policy.
 */
@Injectable()
export class MapSettingsService {
  constructor(private readonly databaseService: DatabaseService) {}

  async get(): Promise<MapSettingsRow> {
    const row = await this.databaseService
      .getConnection()('map_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<MapSettingsRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'MAP_SETTINGS_NOT_FOUND',
        message: 'Map settings row is missing; run the migrations.',
      });
    }

    return row;
  }

  async update(
    patch: MapSettingsPatch,
    userId: string,
  ): Promise<MapSettingsRow> {
    const clean: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) clean[key] = value;
    }

    if (Object.keys(clean).length > 0) {
      await this.databaseService
        .getConnection()('map_settings')
        .withSchema(APP)
        .where({ id: 1 })
        .update({ ...clean, updated_by: userId, updated_at: new Date() });
    }

    return this.get();
  }
}
