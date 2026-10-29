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
 * FR-ACC-007 / 009 — journal entries. ACC-ENT: every entry belongs to
 * one book; the book is checked in the service (scope 'any').
 */
@Controller('accounting/journal-entries')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class JournalEntriesController {
  constructor(private readonly journalEntriesService: JournalEntriesService) {}

  @Get()
  @RequirePermission('acc.journal-entry.view', { scope: 'any' })
  listEntries(
    @Query() query: ListJournalEntriesQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<PaginatedJournalEntries> {
    return this.journalEntriesService.listEntries(query, currentUser);
  }

  @Get(':id')
  @RequirePermission('acc.journal-entry.view', { scope: 'any' })
  getEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    return this.journalEntriesService.getEntry(id, currentUser);
  }

  @Post()
  @RequirePermission('acc.journal-entry.create', { scope: 'any' })
  createEntry(
    @Body() dto: CreateJournalEntryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    return this.journalEntriesService.createEntry(dto, currentUser);
  }

  @Patch(':id')
  @RequirePermission('acc.journal-entry.create', { scope: 'any' })
  updateEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateJournalEntryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    return this.journalEntriesService.updateEntry(id, dto, currentUser);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('acc.journal-entry.create', { scope: 'any' })
  deleteEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<void> {
    return this.journalEntriesService.deleteEntry(id, currentUser);
  }

  @Post(':id/actions/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.journal-entry.create', { scope: 'any' })
  submitEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    return this.journalEntriesService.submitEntry(id, currentUser);
  }

  @Post(':id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.journal-entry.approve', { scope: 'any' })
  approveEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    return this.journalEntriesService.approveEntry(id, currentUser);
  }

  @Post(':id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.journal-entry.approve', { scope: 'any' })
  rejectEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectJournalEntryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    return this.journalEntriesService.rejectEntry(id, dto, currentUser);
  }

  @Post(':id/actions/reverse')
  @RequirePermission('acc.journal-entry.void', { scope: 'any' })
  reverseEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseJournalEntryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<JournalEntryDetail> {
    return this.journalEntriesService.reverseEntry(id, dto, currentUser);
  }
}
