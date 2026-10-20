import { Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import { NotificationsStreamBus } from '../notifications/notifications-stream.bus';

const S = 'app';

/*
 * Frontend issue 2.17 — POS / kiosk / QR / kitchen screens reload the
 * menu only when it changed:
 * - every change bumps one menu version (GET /menu/version, and
 *   `menu_version` in the branch menu),
 * - and sends `menu.changed { branch_id, version }` on the live stream
 *   (the notifications SSE). branch_id null = restaurant-wide change.
 */
@Injectable()
export class MenuChangesService {
  private readonly logger = new Logger(MenuChangesService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly bus: NotificationsStreamBus,
  ) {}

  async version(): Promise<{ version: number; changed_at: Date }> {
    const row: unknown = await this.databaseService
      .getConnection()(`${S}.mnu_state`)
      .select('version', 'changed_at')
      .where({ id: 1 })
      .first();
    const state = row as { version: string; changed_at: Date } | undefined;

    return {
      version: Number(state?.version ?? 1),
      changed_at: state?.changed_at ?? new Date(0),
    };
  }

  /*
   * Never fails the request that changed the menu.
   */
  async touch(
    branchId: string | null,
    db?: Knex | Knex.Transaction,
  ): Promise<void> {
    try {
      const conn = db ?? this.databaseService.getConnection();
      const rows: unknown = await conn(`${S}.mnu_state`)
        .where({ id: 1 })
        .update({
          version: conn.raw('version + 1'),
          changed_at: conn.fn.now(),
        })
        .returning(['version']);
      const version = Number((rows as { version: string }[])[0]?.version ?? 0);

      this.bus.publishAfterCommit(conn, [
        { kind: 'menu_changed', branchId, version },
      ]);
    } catch (error) {
      this.logger.warn(`Menu version not updated: ${(error as Error).message}`);
    }
  }
}
