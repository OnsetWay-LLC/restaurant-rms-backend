import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { requireKey, setPageHeaders } from '../common/sal-paging';

import {
  ApplyCreditNoteDto,
  CreateCreditNoteDto,
  ListCreditNotesQueryDto,
} from './credit-notes.dto';
import { CreditNotesService } from './credit-notes.service';

/* FR-SAL-004 — credit notes */
@Controller('sales/credit-notes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CreditNotesController {
  constructor(private readonly notes: CreditNotesService) {}

  @Get()
  @RequirePermission('sal.credit_note.view', { scope: 'any' })
  async list(
    @Query() query: ListCreditNotesQueryDto,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.notes.list(query, scope);

    setPageHeaders(res, result);

    return result;
  }

  @Get(':id')
  @RequirePermission('sal.credit_note.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.notes.get(id, scope);
  }

  @Post()
  @RequirePermission('sal.credit_note.create', { scope: 'any' })
  create(
    @Body() dto: CreateCreditNoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.notes.create(dto, user, scope);
  }

  @Post(':id/cancel')
  @RequirePermission('sal.credit_note.create', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.notes.cancel(id, user, scope);
  }

  @Post(':id/post')
  @RequirePermission('sal.credit_note.approve', { scope: 'any' })
  post(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.notes.post(id, requireKey(key), user, scope);
  }

  @Post(':id/apply')
  @RequirePermission('sal.credit_note.approve', { scope: 'any' })
  apply(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApplyCreditNoteDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.notes.apply(id, dto, requireKey(key), user, scope);
  }
}
