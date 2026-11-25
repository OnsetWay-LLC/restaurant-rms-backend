import { Injectable, NotFoundException } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import type { RegisterDeviceDto } from '../dto/ntf-channels.dto';

const APP = 'app';

export interface PushDeviceView {
  id: string;
  platform: 'android' | 'ios' | 'web';
  provider: 'fcm' | 'apns';
  app_id: string | null;
  device_label: string | null;
  is_active: boolean;
  last_error: string | null;
  last_seen_at: Date;
  created_at: Date;
  /* only the end of the token */
  token_hint: string;
}

interface DeviceRow {
  id: string;
  platform: 'android' | 'ios' | 'web';
  provider: 'fcm' | 'apns';
  token: string;
  app_id: string | null;
  device_label: string | null;
  is_active: boolean;
  last_error: string | null;
  last_seen_at: Date;
  created_at: Date;
}

function toView(row: DeviceRow): PushDeviceView {
  return {
    id: row.id,
    platform: row.platform,
    provider: row.provider,
    app_id: row.app_id,
    device_label: row.device_label,
    is_active: row.is_active,
    last_error: row.last_error,
    last_seen_at: row.last_seen_at,
    created_at: row.created_at,
    token_hint: `...${row.token.slice(-6)}`,
  };
}

/*
 * Z2_FIN - the push tokens of a signed-in user's devices (staff app / PWA).
 * A token belongs to one user at a time: registering it again from another
 * account (shared tablet) moves it to the new user.
 */
@Injectable()
export class NtfDevicesService {
  constructor(private readonly databaseService: DatabaseService) {}

  async register(
    userId: string,
    dto: RegisterDeviceDto,
  ): Promise<PushDeviceView> {
    const db = this.databaseService.getConnection();
    const provider = dto.provider ?? (dto.platform === 'ios' ? 'apns' : 'fcm');
    const rows = await db('ntf_push_devices')
      .withSchema(APP)
      .insert({
        user_id: userId,
        platform: dto.platform,
        provider,
        token: dto.token,
        app_id: dto.app_id ?? null,
        device_label: dto.device_label ?? null,
      })
      .onConflict('token')
      .merge({
        user_id: userId,
        platform: dto.platform,
        provider,
        app_id: dto.app_id ?? null,
        device_label: dto.device_label ?? null,
        is_active: true,
        last_error: null,
        last_seen_at: new Date(),
      })
      .returning<DeviceRow[]>('*');

    return toView(rows[0]);
  }

  async list(userId: string): Promise<PushDeviceView[]> {
    const rows = await this.databaseService
      .getConnection()('ntf_push_devices')
      .withSchema(APP)
      .where({ user_id: userId })
      .orderBy('created_at', 'desc')
      .select<DeviceRow[]>('*');

    return rows.map(toView);
  }

  async remove(userId: string, id: string): Promise<{ deleted: true }> {
    const count = await this.databaseService
      .getConnection()('ntf_push_devices')
      .withSchema(APP)
      .where({ id, user_id: userId })
      .delete();

    if (count === 0) {
      throw new NotFoundException({
        code: 'NTF_DEVICE_NOT_FOUND',
        message: 'Device was not found.',
      });
    }

    return { deleted: true };
  }

  /* sign-out: forget the token of this device */
  async removeByToken(
    userId: string,
    token: string,
  ): Promise<{ deleted: boolean }> {
    const count = await this.databaseService
      .getConnection()('ntf_push_devices')
      .withSchema(APP)
      .where({ token, user_id: userId })
      .delete();

    return { deleted: count > 0 };
  }
}
