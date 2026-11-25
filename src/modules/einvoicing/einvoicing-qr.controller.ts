import {
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Sse,
  UseGuards,
} from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import {
  distinctUntilChanged,
  from,
  map,
  switchMap,
  takeUntil,
  takeWhile,
  timer,
} from 'rxjs';
import type { Observable } from 'rxjs';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../auth/authorization/permission-check';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { EinDocumentsService } from './documents/ein-documents.service';
import { EinMapperService } from './documents/ein-mapper.service';
import { QrQueryDto } from './dto/einvoicing.dto';
import { EinvoiceService } from './einvoice.service';
import type { QrResult } from './einvoice.service';
import { ERR } from './einvoicing.constants';
import type { SourceType } from './einvoicing.constants';

/* who may read the QR of a sale: e-invoicing viewers or the viewers of that sale */
const QR_PERMISSIONS: Record<SourceType, string[]> = {
  pos_invoice: ['ein.document.view', 'pos.invoice.view'],
  pos_refund: ['ein.document.view', 'pos.invoice.view'],
  sal_invoice: ['ein.document.view', 'sal.invoice.view'],
  sal_credit_note: ['ein.document.view', 'sal.credit_note.view'],
  sal_invoice_void: [
    'ein.document.view',
    'sal.invoice.view',
    'sal.credit_note.view',
  ],
};

/*
 * EIN - the QR of a sale (placeholder until the authority answers).
 * The cashier does not hold ein.document.view, so this route checks "ein.document.view
 * OR the invoice view permission of the module" itself instead of one route permission.
 */
@Controller('einvoicing')
@UseGuards(JwtAuthGuard)
export class EinQrController {
  constructor(
    private readonly einvoice: EinvoiceService,
    private readonly mapper: EinMapperService,
  ) {}

  @Get('qr')
  async qr(
    @Query() query: QrQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<QrResult> {
    await this.assertCanView(query, user);

    return this.einvoice.qrFor(query.source_type, query.source_id);
  }

  /*
   * Push for the cashier screen: sends the current state, then a new event
   * whenever it changes, and ends when the real QR has arrived (or the
   * country is off). Same pattern as pos/stream/floor: a 2 s check inside
   * the SSE, token in the Authorization header. Closes by itself after 10 min.
   */
  @Sse('qr/stream')
  async stream(
    @Query() query: QrQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<Observable<MessageEvent>> {
    await this.assertCanView(query, user);

    return timer(0, 2000).pipe(
      switchMap(() =>
        from(this.einvoice.qrFor(query.source_type, query.source_id)),
      ),
      distinctUntilChanged(
        (a: QrResult, b: QrResult) =>
          a.status === b.status &&
          a.is_placeholder === b.is_placeholder &&
          a.qr_payload === b.qr_payload &&
          a.enabled === b.enabled,
      ),
      takeWhile(
        (state: QrResult) => state.enabled && state.is_placeholder,
        true,
      ),
      takeUntil(timer(10 * 60 * 1000)),
      map((state: QrResult) => ({ type: 'einvoice_qr', data: state })),
    );
  }

  private async assertCanView(
    query: QrQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    const header = await this.mapper.header(query.source_type, query.source_id);

    if (!header) {
      throw new NotFoundException({
        code: ERR.SOURCE_NOT_FOUND,
        message: 'The sale was not found.',
      });
    }

    const allowed = QR_PERMISSIONS[query.source_type].some((code) =>
      hasPermissionForBranch(
        user.authorization.assignments,
        code,
        header.branch_id,
      ),
    );

    if (!allowed) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot view the e-invoice QR of this branch.',
      });
    }
  }
}

/* EIN - manual resolution for credit notes */
@Controller('einvoicing')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class EinCreditNoteController {
  constructor(
    private readonly einvoice: EinvoiceService,
    private readonly documents: EinDocumentsService,
  ) {}

  /* EIN_ORIGINAL_NOT_FOUND: report the original invoice late, then the credit note follows */
  @Post('documents/:id/actions/report-original')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ein.document.submit', { scope: 'any' })
  async reportOriginal(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.toSummary(
      await this.einvoice.reportOriginal(
        id,
        user.claims.sub,
        (branchId: string) => {
          assertBranchInScope(scope, branchId);
        },
      ),
    );
  }
}
