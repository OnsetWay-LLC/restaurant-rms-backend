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
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import {
  ImportStatementDto,
  ListDisputesQueryDto,
  NoteDto,
  OptionalNoteDto,
  PagingQueryDto,
  ReconLinesQueryDto,
  RunReconciliationDto,
} from '../dto/pay.dto';
import { PayDisputesService } from '../webhooks/pay-disputes.service';

import { PayReconciliationService } from './pay-reconciliation.service';

/* FR-PAY-014 — reconciliation of the provider statement */
@Controller('payments/reconciliations')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PayReconciliationController {
  constructor(private readonly recon: PayReconciliationService) {}

  @Post()
  @RequirePermission('pay.reconcile.manage', { scope: 'any' })
  run(
    @Body() dto: RunReconciliationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.recon.run(dto, user.claims.sub);
  }

  /* statement supplied by the owner (file already parsed by the frontend) when the provider API is not used */
  @Post('import')
  @RequirePermission('pay.reconcile.manage', { scope: 'any' })
  importStatement(
    @Body() dto: ImportStatementDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.recon.importStatement(dto, user.claims.sub);
  }

  @Get()
  @RequirePermission('pay.reconcile.view', { scope: 'any' })
  list(@Query() query: PagingQueryDto) {
    return this.recon.list(query);
  }

  @Get(':id')
  @RequirePermission('pay.reconcile.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ReconLinesQueryDto,
  ) {
    return this.recon.get(id, query, query.match_status);
  }

  @Post(':id/lines/:lineId/actions/acknowledge')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pay.reconcile.manage', { scope: 'any' })
  acknowledge(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: NoteDto,
  ) {
    return this.recon.acknowledge(id, lineId, dto.note);
  }

  @Post(':id/actions/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pay.reconcile.manage', { scope: 'any' })
  close(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: OptionalNoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.recon.close(id, dto.note, user.claims.sub);
  }
}

/* FR-PAY-013 — chargebacks */
@Controller('payments/disputes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PayDisputesController {
  constructor(private readonly disputes: PayDisputesService) {}

  @Get()
  @RequirePermission('pay.dispute.view', { scope: 'any' })
  list(
    @Query() query: ListDisputesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.disputes.list(query, scope, query.status);
  }

  @Patch(':id/note')
  @RequirePermission('pay.dispute.manage', { scope: 'any' })
  note(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: NoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.disputes.setNote(id, dto.note, user.claims.sub);
  }
}
