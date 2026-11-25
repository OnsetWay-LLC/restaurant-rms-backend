import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { NtfChannelsService } from './channels/ntf-channels.service';
import type { Readiness } from './channels/ntf-channels.service';
import type {
  ArchiveAllQueryDto,
  ListNotificationsQueryDto,
  NotificationFilterDto,
  UpdatePreferencesDto,
} from './dto/notifications.dto';
import {
  isLockedType,
  lockedTypesOf,
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_TYPES,
  typesOf,
} from './notification-types';
import { NotificationsStreamBus } from './notifications-stream.bus';
import { NotificationsRepository } from './notifications.repository';
import type {
  InboxFilter,
  InboxRow,
  NotificationCounts,
  NotificationPreferences,
  NotificationView,
  PreferencesRow,
} from './notifications.types';

function notFound(): NotFoundException {
  return new NotFoundException({
    code: 'NOTIFICATION_NOT_FOUND',
    message: 'Notification was not found.',
  });
}

export function toView(row: InboxRow): NotificationView {
  return {
    id: row.id,
    type: row.type,
    category: row.category,
    priority: row.priority,
    params: row.params,
    entity:
      row.entity_kind && row.entity_id
        ? { kind: row.entity_kind, id: row.entity_id, label: row.entity_label }
        : null,
    branch:
      row.branch_id && row.branch_name
        ? { id: row.branch_id, name: row.branch_name }
        : null,
    actor:
      row.actor_user_id && row.actor_name
        ? { user_id: row.actor_user_id, name: row.actor_name, avatar_url: null }
        : null,
    group: row.group_key
      ? { key: row.group_key, count: Number(row.group_count) }
      : null,
    is_read: row.read_at !== null,
    read_at: row.read_at,
    resolved_at: row.resolved_at,
    archived_at: row.archived_at,
    created_at: row.created_at,
  };
}

/*
 * NTF — the user's own notification center. No permission: everybody
 * sees only his own rows (another user's id → 404).
 */
@Injectable()
export class NotificationsInboxService {
  constructor(
    private readonly repository: NotificationsRepository,
    private readonly bus: NotificationsStreamBus,
    private readonly channels: NtfChannelsService,
  ) {}

  async list(
    userId: string,
    query: ListNotificationsQueryDto,
  ): Promise<{ items: NotificationView[]; next_cursor: string | null }> {
    const limit = query.limit ?? 20;
    const cursor = query.cursor ? this.decodeCursor(query.cursor) : null;
    const rows = await this.repository.listInbox(
      userId,
      this.filterOf(query),
      cursor,
      limit,
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];

    return {
      items: page.map(toView),
      next_cursor:
        rows.length > limit && last
          ? Buffer.from(`${last.cursor_ts}|${last.id}`).toString('base64url')
          : null,
    };
  }

  counts(userId: string): Promise<NotificationCounts> {
    return this.repository.counts(userId);
  }

  async setRead(
    userId: string,
    id: string,
    read: boolean,
  ): Promise<NotificationView> {
    await this.own(userId, id);
    await this.repository.updateRecipient(this.repository.knex, id, {
      read_at: read
        ? this.repository.knex.raw('COALESCE(read_at, now())')
        : null,
    });
    this.bus.publish([{ userId, kind: 'updated', rowId: id }]);

    return this.view(userId, id);
  }

  async setArchived(
    userId: string,
    id: string,
    archived: boolean,
  ): Promise<NotificationView> {
    await this.own(userId, id);
    await this.repository.updateRecipient(this.repository.knex, id, {
      archived_at: archived ? new Date() : null,
    });
    this.bus.publish([{ userId, kind: 'updated', rowId: id }]);

    return this.view(userId, id);
  }

  async readAll(
    userId: string,
    query: NotificationFilterDto,
  ): Promise<{ updated: number }> {
    const updated = await this.repository.bulkUpdate(
      userId,
      { ...this.filterOf(query), status: 'unread' },
      { read_at: new Date() },
    );

    if (updated > 0) this.bus.publish([{ userId, kind: 'counts' }]);

    return { updated };
  }

  /*
   * "Clear all": the read ones by default. archived_at is returned for
   * the undo (unarchive-all).
   */
  async archiveAll(
    userId: string,
    query: ArchiveAllQueryDto,
  ): Promise<{ archived: number; archived_at: string }> {
    const at = new Date();
    const filter = this.filterOf(query);
    const archived = await this.repository.bulkUpdate(
      userId,
      query.include_unread ? filter : { ...filter, status: 'read' },
      { archived_at: at },
    );

    if (archived > 0) this.bus.publish([{ userId, kind: 'counts' }]);

    return { archived, archived_at: at.toISOString() };
  }

  async unarchiveAll(
    userId: string,
    archivedAt: string,
  ): Promise<{ restored: number }> {
    const restored = await this.repository.unarchiveBatch(userId, archivedAt);

    if (restored > 0) this.bus.publish([{ userId, kind: 'counts' }]);

    return { restored };
  }

  /* ------------------------------ preferences --------------------- */

  async preferences(userId: string): Promise<NotificationPreferences> {
    const [row] = await this.repository.preferencesOf(this.repository.knex, [
      userId,
    ]);

    return this.preferencesView(row, await this.channels.readiness());
  }

  async updatePreferences(
    userId: string,
    dto: UpdatePreferencesDto,
  ): Promise<NotificationPreferences> {
    const [row] = await this.repository.preferencesOf(this.repository.knex, [
      userId,
    ]);
    const categories = { ...(row?.categories ?? {}) };

    for (const entry of dto.categories ?? []) {
      const all = typesOf(entry.category);
      const locked = lockedTypesOf(entry.category);

      if (
        entry.in_app === false &&
        all.length > 0 &&
        locked.length === all.length
      ) {
        throw new UnprocessableEntityException({
          code: 'NOTIFICATION_TYPE_LOCKED',
          message: `The ${entry.category} notifications cannot be switched off.`,
          types: locked,
        });
      }

      categories[entry.category] = {
        ...(categories[entry.category] ?? {}),
        ...(entry.in_app !== undefined ? { in_app: entry.in_app } : {}),
        /* Z2_FIN: e-mail and push are real channels now (used only when configured) */
        ...(entry.email !== undefined ? { email: entry.email } : {}),
        ...(entry.push !== undefined ? { push: entry.push } : {}),
      };
    }

    const data: Record<string, unknown> = {
      categories: JSON.stringify(categories),
      updated_at: new Date(),
    };

    if (dto.muted_types !== undefined) {
      const types = [...new Set(dto.muted_types)];

      types.forEach((type) => this.assertMutable(type));
      data.muted_types = types;
    }

    if (dto.quiet_hours !== undefined) {
      data.quiet_enabled = dto.quiet_hours.enabled;
      data.quiet_from = dto.quiet_hours.from ?? row?.quiet_from ?? null;
      data.quiet_to = dto.quiet_hours.to ?? row?.quiet_to ?? null;
    }

    await this.repository.upsertPreferences(userId, data);

    return this.preferences(userId);
  }

  async mute(
    userId: string,
    type: string,
    muted: boolean,
  ): Promise<NotificationPreferences> {
    if (muted) this.assertMutable(type);
    else if (!NOTIFICATION_TYPES[type]) this.unknownType(type);

    const [row] = await this.repository.preferencesOf(this.repository.knex, [
      userId,
    ]);
    const current = new Set(row?.muted_types ?? []);

    if (muted) current.add(type);
    else current.delete(type);

    await this.repository.upsertPreferences(userId, {
      muted_types: [...current],
      updated_at: new Date(),
    });

    return this.preferences(userId);
  }

  /* ------------------------------ helpers ------------------------- */

  private preferencesView(
    row: PreferencesRow | undefined,
    readiness: Readiness,
  ): NotificationPreferences {
    return {
      categories: NOTIFICATION_CATEGORIES.map((category) => ({
        category,
        in_app: row?.categories[category]?.in_app !== false,
        email: row?.categories[category]?.email === true,
        push: row?.categories[category]?.push === true,
        /* Z2_FIN: true only when the channel is configured and enabled by the admin */
        available: { email: readiness.email, push: readiness.push },
        locked: lockedTypesOf(category),
      })),
      muted_types: row?.muted_types ?? [],
      quiet_hours: {
        enabled: row?.quiet_enabled ?? false,
        from: row?.quiet_from ?? null,
        to: row?.quiet_to ?? null,
      },
    };
  }

  private assertMutable(type: string): void {
    if (!NOTIFICATION_TYPES[type]) this.unknownType(type);

    if (isLockedType(type)) {
      throw new UnprocessableEntityException({
        code: 'NOTIFICATION_TYPE_LOCKED',
        message: `${type} cannot be switched off.`,
        type,
      });
    }
  }

  private unknownType(type: string): never {
    throw new UnprocessableEntityException({
      code: 'UNKNOWN_NOTIFICATION_TYPE',
      message: `Unknown notification type ${type}.`,
      type,
    });
  }

  private async own(userId: string, id: string): Promise<void> {
    if (!(await this.repository.findOwn(userId, id))) throw notFound();
  }

  private async view(userId: string, id: string): Promise<NotificationView> {
    const row = await this.repository.findView(userId, id);

    if (!row) throw notFound();

    return toView(row);
  }

  private filterOf(query: NotificationFilterDto): InboxFilter {
    const categories = query.category
      ? query.category
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean)
      : undefined;

    for (const category of categories ?? []) {
      if (!(NOTIFICATION_CATEGORIES as readonly string[]).includes(category)) {
        throw new UnprocessableEntityException({
          code: 'INVALID_CATEGORY',
          message: `Unknown category ${category}.`,
          allowed: NOTIFICATION_CATEGORIES,
        });
      }
    }

    return {
      status: query.status,
      priority: query.priority,
      categories,
      q: query.q?.trim() || undefined,
      branch_id: query.branch_id,
      from: query.from,
      to: query.to,
    };
  }

  private decodeCursor(cursor: string): { ts: string; id: string } {
    const [ts, id] = Buffer.from(cursor, 'base64url').toString().split('|');

    if (
      !ts ||
      !id ||
      Number.isNaN(Date.parse(ts)) ||
      !/^[0-9a-f-]{36}$/i.test(id)
    ) {
      throw new UnprocessableEntityException({
        code: 'INVALID_CURSOR',
        message: 'The cursor is not valid.',
      });
    }

    return { ts, id };
  }
}
