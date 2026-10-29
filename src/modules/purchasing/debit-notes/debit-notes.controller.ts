import {
  Body,
  Controller,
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
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { DebitNotesService } from './debit-notes.service';
import {
  CancelDebitNoteDto,
  CreateDebitNoteDto,
  ListDebitNotesQueryDto,
  UpdateDebitNoteDto,
} from './dto/debit-note.dto';

/*
 * FR-PUR-012 — supplier debit notes. Notes of kind "return" are created
 * by the return posting; only "manual" notes are written here.
 */
@Controller('purchasing/debit-notes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DebitNotesController {
  constructor(private readonly debitNotes: DebitNotesService) {}

  @Get()
  @RequirePermission('pur.debitnote.view', { scope: 'any' })
  list(
    @Query() query: ListDebitNotesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.debitNotes.list(query, scope);
  }

  @Get(':id')
  @RequirePermission('pur.debitnote.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.debitNotes.get(id, scope);
  }

  @Post()
  @RequirePermission('pur.debitnote.create', { scope: 'any' })
  create(
    @Body() dto: CreateDebitNoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.debitNotes.create(dto, user, scope);
  }

  @Patch(':id')
  @RequirePermission('pur.debitnote.create', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDebitNoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.debitNotes.update(id, dto, user, scope);
  }

  @Post(':id/actions/post')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.debitnote.post', { scope: 'any' })
  post(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.debitNotes.post(id, user, scope);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.debitnote.post', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelDebitNoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.debitNotes.cancel(id, dto, user, scope);
  }
}
