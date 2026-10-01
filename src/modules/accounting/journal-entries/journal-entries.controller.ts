import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CreateJournalEntryDto } from './dto/create-journal-entry.dto';
import { ListJournalEntriesQueryDto } from './dto/list-journal-entries-query.dto';
import { RejectJournalEntryDto } from './dto/reject-journal-entry.dto';
import { ReverseJournalEntryDto } from './dto/reverse-journal-entry.dto';
import { UpdateJournalEntryDto } from './dto/update-journal-entry.dto';

import { JournalEntriesService } from './journal-entries.service';

import type {
  JournalEntryDetail,
  PaginatedJournalEntries,
} from './journal-entries.types';

/*
 * FR-ACC-007 / 009 — journal entries (parent only).
 */
@Controller('accounting/journal-entries')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class JournalEntriesController {
  constructor(private readonly journalEntriesService: JournalEntriesService) {}

  @Get()
  @RequirePermission('acc.journal-entry.view', { scope: 'tenant' })
  listEntries(
    @Query() query: ListJournalEntriesQueryDto,
  ): Promise<PaginatedJournalEntries> {
    return this.journalEntriesService.listEntries(query);
  }

  @Get(':id')
  @RequirePermission('acc.journal-entry.view', { scope: 'tenant' })
  getEntry(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<JournalEntryDetail> {
    return this.journalEntriesService.getEntry(id);
  }

  @Post()
  @RequirePermission('acc.journal-entry.create', { scope: 'tenant' })
  createEntry(
    @Body() dto: CreateJournalEntryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    return this.journalEntriesService.createEntry(dto, currentUser.claims.sub);
  }

  @Patch(':id')
  @RequirePermission('acc.journal-entry.create', { scope: 'tenant' })
  updateEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateJournalEntryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    return this.journalEntriesService.updateEntry(
      id,
      dto,
      currentUser.claims.sub,
    );
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('acc.journal-entry.create', { scope: 'tenant' })
  deleteEntry(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    return this.journalEntriesService.deleteEntry(id);
  }

  @Post(':id/actions/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.journal-entry.create', { scope: 'tenant' })
  submitEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    return this.journalEntriesService.submitEntry(id, currentUser.claims.sub);
  }

  @Post(':id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.journal-entry.approve', { scope: 'tenant' })
  approveEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    return this.journalEntriesService.approveEntry(id, currentUser.claims.sub);
  }

  @Post(':id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.journal-entry.approve', { scope: 'tenant' })
  rejectEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectJournalEntryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    return this.journalEntriesService.rejectEntry(
      id,
      dto,
      currentUser.claims.sub,
    );
  }

  @Post(':id/actions/reverse')
  @RequirePermission('acc.journal-entry.void', { scope: 'tenant' })
  reverseEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseJournalEntryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    return this.journalEntriesService.reverseEntry(
      id,
      dto,
      currentUser.claims.sub,
    );
  }
}
