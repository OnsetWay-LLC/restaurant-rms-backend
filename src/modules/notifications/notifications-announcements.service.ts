import {
  ForbiddenException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
  ConflictException,
} from '@nestjs/common';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';

import type {
  CreateAnnouncementDto,
  ListAnnouncementsQueryDto,
} from './dto/notifications-admin.dto';
import { NotificationsJobsRepository } from './notifications-jobs.repository';
import type { AnnouncementRow } from './notifications-jobs.repository';
import { NotificationsStreamBus } from './notifications-stream.bus';
import { NotificationsService } from './notifications.service';

export type AnnouncementView = Omit<AnnouncementRow, 'notification_id'>;

function toView(row: AnnouncementRow): AnnouncementView {
  const { notification_id: _notificationId, ...view } = row;

  void _notificationId;

  return { ...view, recipients_count: Number(view.recipients_count) };
}

/*
 * NTF N-5 — announcements (announcement.published). Everybody / roles
 * need the permission restaurant-wide; branches must be in the sender's
 * scope.
 */
@Injectable()
export class NotificationsAnnouncementsService {
  constructor(
    private readonly repository: NotificationsJobsRepository,
    private readonly notifications: NotificationsService,
    private readonly bus: NotificationsStreamBus,
  ) {}

  async create(
    dto: CreateAnnouncementDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<AnnouncementView> {
    const branchIds =
      dto.audience_type === 'branches' ? (dto.branch_ids ?? []) : [];
    const roleIds = dto.audience_type === 'roles' ? (dto.role_ids ?? []) : [];

    if (dto.audience_type !== 'branches' && !scope.all_branches) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        code: 'SCOPE_OUT_OF_BOUNDS',
        message: 'Only restaurant-wide senders can address everybody or roles.',
      });
    }

    if (dto.audience_type === 'branches') {
      if (branchIds.length === 0) throw this.audienceRequired('branch_ids');

      branchIds.forEach((id) => assertBranchInScope(scope, id));

      if (
        (await this.repository.countExisting(
          this.repository.knex,
          'branches',
          branchIds,
        )) !== branchIds.length
      ) {
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'One or more branches were not found.',
        });
      }
    }

    if (dto.audience_type === 'roles') {
      if (roleIds.length === 0) throw this.audienceRequired('role_ids');

      if (
        (await this.repository.countExisting(
          this.repository.knex,
          'sec_roles',
          roleIds,
        )) !== roleIds.length
      ) {
        throw new NotFoundException({
          code: 'ROLE_NOT_FOUND',
          message: 'One or more roles were not found.',
        });
      }
    }

    const id = await this.repository.knex.transaction(async (trx) => {
      const users = (
        await this.repository.audienceUsers(
          trx,
          dto.audience_type,
          branchIds,
          roleIds,
        )
      ).filter((userId) => userId !== actorUserId);

      if (users.length === 0) {
        throw new UnprocessableEntityException({
          code: 'ANNOUNCEMENT_NO_RECIPIENTS',
          message: 'Nobody matches this audience.',
        });
      }

      const title = dto.title.trim();
      const body = dto.body.trim();
      const announcementId = await this.repository.insertAnnouncement(trx, {
        title,
        body,
        audience_type: dto.audience_type,
        branch_ids: `{${branchIds.join(',')}}`,
        role_ids: `{${roleIds.join(',')}}`,
        created_by: actorUserId,
      });
      const dedupeKey = `announcement.published:${announcementId}`;

      await this.notifications.notify(trx, {
        type: 'announcement.published',
        /* 4.9 — who sent it */
        params: {
          title,
          body,
          actor: {
            id: actorUserId,
            name: await this.repository.actorName(trx, actorUserId),
          },
        },
        entity: { kind: 'announcement', id: announcementId, label: title },
        actorUserId,
        recipients: { userIds: users },
        dedupeKey,
      });

      const notificationId = await this.repository.notificationIdByDedupe(
        trx,
        dedupeKey,
      );

      await this.repository.updateAnnouncement(trx, announcementId, {
        notification_id: notificationId,
        recipients_count: notificationId
          ? await this.repository.recipientsCount(trx, notificationId)
          : 0,
      });

      return announcementId;
    });

    return this.get(id);
  }

  /*
   * Restaurant-wide senders see every announcement; the others their own.
   */
  async list(
    query: ListAnnouncementsQueryDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<{ items: AnnouncementView[]; page: number; limit: number }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const rows = await this.repository.listAnnouncements(
      scope.all_branches ? null : actorUserId,
      query.include_withdrawn === 'true',
      limit,
      (page - 1) * limit,
    );

    return { items: rows.map(toView), page, limit };
  }

  /*
   * Withdraw: it leaves every inbox (the live stream updates the counts).
   */
  async withdraw(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<AnnouncementView> {
    await this.repository.knex.transaction(async (trx) => {
      const row = await this.repository.findAnnouncement(trx, id);

      if (!row) throw this.notFound();

      if (!scope.all_branches && row.created_by !== actorUserId) {
        throw new ForbiddenException({
          statusCode: HttpStatus.FORBIDDEN,
          code: 'SCOPE_OUT_OF_BOUNDS',
          message: 'You can only withdraw your own announcements.',
        });
      }

      if (row.withdrawn_at) {
        throw new ConflictException({
          code: 'ANNOUNCEMENT_ALREADY_WITHDRAWN',
          message: 'This announcement is already withdrawn.',
        });
      }

      await this.repository.updateAnnouncement(trx, id, {
        withdrawn_at: new Date(),
        withdrawn_by: actorUserId,
      });

      if (row.notification_id) {
        const users = await this.repository.archiveAnnouncementRows(
          trx,
          row.notification_id,
        );

        this.bus.publishAfterCommit(
          trx,
          users.map((userId) => ({ userId, kind: 'counts' as const })),
        );
      }
    });

    return this.get(id);
  }

  private async get(id: string): Promise<AnnouncementView> {
    const row = await this.repository.findAnnouncement(
      this.repository.knex,
      id,
    );

    if (!row) throw this.notFound();

    return toView(row);
  }

  private audienceRequired(field: string): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'ANNOUNCEMENT_AUDIENCE_REQUIRED',
      message: `${field} is required for this audience.`,
      field,
    });
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'ANNOUNCEMENT_NOT_FOUND',
      message: 'Announcement was not found.',
    });
  }
}
