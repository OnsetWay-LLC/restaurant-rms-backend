import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';

import {
  ArchiveAllQueryDto,
  ListNotificationsQueryDto,
  NotificationFilterDto,
  UnarchiveAllDto,
  UpdatePreferencesDto,
} from './dto/notifications.dto';
import { NotificationsInboxService } from './notifications-inbox.service';
import type {
  NotificationCounts,
  NotificationPreferences,
  NotificationView,
} from './notifications.types';

/*
 * NTF part N-1 — the current user's notification center. No
 * permission: every user sees and changes only his own notifications.
 */
@Controller('notifications')
@UseGuards(JwtAuthGuard)
export class NotificationsController {
  constructor(private readonly inbox: NotificationsInboxService) {}

  @Get()
  list(
    @Query() query: ListNotificationsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ items: NotificationView[]; next_cursor: string | null }> {
    return this.inbox.list(user.claims.sub, query);
  }

  @Get('counts')
  counts(
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<NotificationCounts> {
    return this.inbox.counts(user.claims.sub);
  }

  @Get('preferences')
  preferences(
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<NotificationPreferences> {
    return this.inbox.preferences(user.claims.sub);
  }

  @Put('preferences')
  updatePreferences(
    @Body() dto: UpdatePreferencesDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<NotificationPreferences> {
    return this.inbox.updatePreferences(user.claims.sub, dto);
  }

  @Post('types/:type/mute')
  @HttpCode(HttpStatus.OK)
  mute(
    @Param('type') type: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<NotificationPreferences> {
    return this.inbox.mute(user.claims.sub, type, true);
  }

  @Delete('types/:type/mute')
  unmute(
    @Param('type') type: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<NotificationPreferences> {
    return this.inbox.mute(user.claims.sub, type, false);
  }

  @Post('read-all')
  @HttpCode(HttpStatus.OK)
  readAll(
    @Query() query: NotificationFilterDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ updated: number }> {
    return this.inbox.readAll(user.claims.sub, query);
  }

  @Post('archive-all')
  @HttpCode(HttpStatus.OK)
  archiveAll(
    @Query() query: ArchiveAllQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ archived: number; archived_at: string }> {
    return this.inbox.archiveAll(user.claims.sub, query);
  }

  @Post('unarchive-all')
  @HttpCode(HttpStatus.OK)
  unarchiveAll(
    @Body() dto: UnarchiveAllDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ restored: number }> {
    return this.inbox.unarchiveAll(user.claims.sub, dto.archived_at);
  }

  @Post(':id/read')
  @HttpCode(HttpStatus.OK)
  read(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<NotificationView> {
    return this.inbox.setRead(user.claims.sub, id, true);
  }

  @Post(':id/unread')
  @HttpCode(HttpStatus.OK)
  unread(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<NotificationView> {
    return this.inbox.setRead(user.claims.sub, id, false);
  }

  @Post(':id/archive')
  @HttpCode(HttpStatus.OK)
  archive(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<NotificationView> {
    return this.inbox.setArchived(user.claims.sub, id, true);
  }

  @Post(':id/unarchive')
  @HttpCode(HttpStatus.OK)
  unarchive(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<NotificationView> {
    return this.inbox.setArchived(user.claims.sub, id, false);
  }
}
