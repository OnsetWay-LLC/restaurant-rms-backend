import {
  BadRequestException,
  Body,
  Controller,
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
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { EinDocumentsService } from './documents/ein-documents.service';
import {
  CancelDocumentDto,
  ListDocumentsQueryDto,
  SubmitForDto,
  SummaryQueryDto,
  UpdateCountrySettingsDto,
} from './dto/einvoicing.dto';
import { EinvoiceService } from './einvoice.service';
import { ERR } from './einvoicing.constants';
import { EinJobsService } from './jobs/ein-jobs.service';
import { EinSettingsService } from './settings/ein-settings.service';

function countryOf(raw: string): string {
  const code = raw.toUpperCase();

  if (!/^[A-Z]{2}$/.test(code)) {
    throw new BadRequestException({
      code: ERR.COUNTRY_UNKNOWN,
      message: 'country_code must be a two letter ISO country code.',
    });
  }

  return code;
}

/* EIN - e-invoicing: countries / settings (view + configure) */
@Controller('einvoicing')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class EinSettingsController {
  constructor(private readonly settings: EinSettingsService) {}

  @Get('countries')
  @RequirePermission('ein.settings.view', { scope: 'any' })
  countries() {
    return this.settings.listCountries();
  }

  @Get('countries/:code')
  @RequirePermission('ein.settings.view', { scope: 'any' })
  country(@Param('code') code: string) {
    return this.settings.getCountry(countryOf(code));
  }

  @Get('settings/:country_code')
  @RequirePermission('ein.settings.view', { scope: 'any' })
  get(@Param('country_code') country: string) {
    return this.settings.get(countryOf(country));
  }

  @Put('settings/:country_code')
  @RequirePermission('ein.settings.configure', { scope: 'any' })
  update(
    @Param('country_code') country: string,
    @Body() dto: UpdateCountrySettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.settings.update(countryOf(country), dto, user.claims.sub);
  }

  @Post('settings/:country_code/actions/test-connection')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ein.settings.configure', { scope: 'any' })
  test(@Param('country_code') country: string) {
    return this.settings.testConnection(countryOf(country));
  }
}

/* EIN - documents: list, detail, QR, retry / resubmit / cancel, manual submit */
@Controller('einvoicing')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class EinDocumentsController {
  constructor(
    private readonly documents: EinDocumentsService,
    private readonly einvoice: EinvoiceService,
    private readonly jobs: EinJobsService,
  ) {}

  @Get('documents')
  @RequirePermission('ein.document.view', { scope: 'any' })
  list(
    @Query() query: ListDocumentsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.list(query, scope);
  }

  @Post('documents/actions/submit-for')
  @RequirePermission('ein.document.submit', { scope: 'any' })
  async submitFor(
    @Body() dto: SubmitForDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    const row = await this.einvoice.submitFor(
      dto.source_type,
      dto.source_id,
      user.claims.sub,
      (branchId) => {
        assertBranchInScope(scope, branchId);
      },
    );

    return this.documents.toSummary(row);
  }

  @Post('documents/actions/run-queue')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ein.document.retry', { scope: 'any' })
  runQueue() {
    return this.jobs.tick();
  }

  @Get('documents/:id')
  @RequirePermission('ein.document.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.get(id, scope);
  }

  @Get('documents/:id/attempts')
  @RequirePermission('ein.document.view', { scope: 'any' })
  attempts(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.attempts(id, scope);
  }

  @Get('documents/:id/qr')
  @RequirePermission('ein.document.view', { scope: 'any' })
  qr(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.qr(id, scope);
  }

  @Post('documents/:id/actions/retry')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ein.document.retry', { scope: 'any' })
  async retry(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    await this.documents.requireInScope(id, scope);

    return this.documents.toSummary(
      await this.einvoice.retry(id, user.claims.sub),
    );
  }

  @Post('documents/:id/actions/resubmit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ein.document.retry', { scope: 'any' })
  async resubmit(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    await this.documents.requireInScope(id, scope);

    return this.documents.toSummary(
      await this.einvoice.resubmit(id, user.claims.sub),
    );
  }

  @Post('documents/:id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ein.document.cancel', { scope: 'any' })
  async cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelDocumentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    await this.documents.requireInScope(id, scope);

    return this.documents.toSummary(
      await this.einvoice.cancel(id, dto.reason, user.claims.sub),
    );
  }
}

/* EIN - reports */
@Controller('einvoicing/reports')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class EinReportsController {
  constructor(private readonly documents: EinDocumentsService) {}

  @Get('summary')
  @RequirePermission('ein.report.view', { scope: 'any' })
  summary(
    @Query() query: SummaryQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.documents.summary(query, scope);
  }
}
