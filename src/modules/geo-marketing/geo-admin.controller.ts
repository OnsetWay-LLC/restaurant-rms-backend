import {
  BadRequestException,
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
  Put,
  Query,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  ActivateOfferDto,
  AppleWalletConfigDto,
  CreateOfferDto,
  GeoReportQueryDto,
  GoogleWalletConfigDto,
  ListPingsQueryDto,
  ListSubscribersQueryDto,
  PassPreviewQueryDto,
  PublishConsentTextDto,
  SimulatePingDto,
  TestSendDto,
  UpdateGeoSettingsDto,
  UpdateOfferDto,
  UpsertFenceDto,
  WithdrawSubscriberDto,
} from './dto/geo.dto';
import { GeoAdminService } from './geo-admin.service';
import { GeoConsentService } from './geo-consent.service';
import { GeoJobsService } from './geo-jobs.service';
import { GeoOffersService } from './geo-offers.service';
import { GeoPassSyncService } from './geo-pass-sync.service';
import { GeoPingService } from './geo-ping.service';
import { GeoReportsService } from './geo-reports.service';
import { GeoSettingsService } from './geo-settings.service';
import { GeoWalletService } from './geo-wallet.service';
import { GEO_PURPOSES } from './geo.constants';
import type { GeoPurpose } from './geo.constants';

function parsePurpose(value: string | undefined): GeoPurpose | undefined {
  if (value === undefined) return undefined;

  const found = GEO_PURPOSES.find((p) => p === value);

  if (!found) {
    throw new BadRequestException({
      code: 'GEO_PURPOSE_INVALID',
      message: 'Unknown consent purpose.',
    });
  }

  return found;
}

/*
 * Staff API of geo-proximity marketing. Messaging providers (Twilio / Meta)
 * are created through the existing /marketing/providers routes; the helpers
 * here only describe and test them.
 */
@Controller('marketing/geo')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class GeoAdminController {
  constructor(
    private readonly settings: GeoSettingsService,
    private readonly offers: GeoOffersService,
    private readonly wallet: GeoWalletService,
    private readonly consent: GeoConsentService,
    private readonly admin: GeoAdminService,
    private readonly ping: GeoPingService,
    private readonly reports: GeoReportsService,
    private readonly jobs: GeoJobsService,
    private readonly passSync: GeoPassSyncService,
  ) {}

  /* ------------------------------- settings ------------------------------- */

  @Get('settings')
  @RequirePermission('marketing.geo.view', { scope: 'any' })
  getSettings() {
    return this.settings.get();
  }

  @Patch('settings')
  @RequirePermission('marketing.geo.manage', { scope: 'any' })
  async updateSettings(
    @Body() dto: UpdateGeoSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const row = await this.settings.update(dto, user);

    /* the look of the passes changed: issued passes are refreshed */
    if (
      dto.pass_org_name !== undefined ||
      dto.pass_description !== undefined ||
      dto.pass_brand_color !== undefined ||
      dto.pass_text_color !== undefined
    ) {
      await this.passSync.refreshAllSafe();
    }

    return row;
  }

  @Get('fences')
  @RequirePermission('marketing.geo.view', { scope: 'any' })
  fences() {
    return this.settings.listFences();
  }

  @Put('fences/:branchId')
  @RequirePermission('marketing.geo.manage', { scope: 'any' })
  upsertFence(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: UpsertFenceDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.settings.upsertFence(branchId, dto, user);
  }

  /* ----------------------------- consent texts ----------------------------- */

  @Get('consent-texts')
  @RequirePermission('marketing.geo.view', { scope: 'any' })
  texts(@Query('purpose') purpose: string | undefined) {
    return this.settings.listTexts(parsePurpose(purpose));
  }

  @Post('consent-texts')
  @RequirePermission('marketing.geo.manage', { scope: 'any' })
  publishText(
    @Body() dto: PublishConsentTextDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.settings.publishText(dto, user);
  }

  /* -------------------------------- offers -------------------------------- */

  @Get('offers')
  @RequirePermission('marketing.geo.view', { scope: 'any' })
  listOffers(@Query('active') active: string | undefined) {
    return this.offers.list(active === 'true');
  }

  @Post('offers')
  @RequirePermission('marketing.geo.manage', { scope: 'any' })
  createOffer(
    @Body() dto: CreateOfferDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.offers.create(dto, user);
  }

  @Get('offers/:id')
  @RequirePermission('marketing.geo.view', { scope: 'any' })
  getOffer(@Param('id', ParseUUIDPipe) id: string) {
    return this.offers.get(id);
  }

  @Patch('offers/:id')
  @RequirePermission('marketing.geo.manage', { scope: 'any' })
  async updateOffer(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateOfferDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const offer = await this.offers.update(id, dto, user);

    /* additive field: what happened to the passes already issued for this offer */
    return { ...offer, pass_sync: await this.passSync.offerChangedSafe(id) };
  }

  @Post('offers/:id/activate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.geo.manage', { scope: 'any' })
  async activateOffer(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ActivateOfferDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const offer = await this.offers.setActive(id, dto.active, user);

    /* switching an offer off voids its passes; switching it on restores them */
    return { ...offer, pass_sync: await this.passSync.offerChangedSafe(id) };
  }

  @Delete('offers/:id')
  @RequirePermission('marketing.geo.manage', { scope: 'any' })
  removeOffer(@Param('id', ParseUUIDPipe) id: string) {
    return this.offers.remove(id);
  }

  @Post('simulate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.geo.view', { scope: 'any' })
  simulate(@Body() dto: SimulatePingDto) {
    return this.ping.simulate(dto);
  }

  /* -------------------------------- wallet -------------------------------- */

  @Get('wallet')
  @RequirePermission('marketing.geo.view', { scope: 'any' })
  async walletStatus() {
    return { items: await this.wallet.status() };
  }

  @Put('wallet/apple')
  @RequirePermission('marketing.geo.manage', { scope: 'any' })
  async updateApple(
    @Body() dto: AppleWalletConfigDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return { items: await this.wallet.updateApple(dto, user) };
  }

  @Put('wallet/google')
  @RequirePermission('marketing.geo.manage', { scope: 'any' })
  async updateGoogle(
    @Body() dto: GoogleWalletConfigDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return { items: await this.wallet.updateGoogle(dto, user) };
  }

  /* an .pkpass (apple) or a JSON with the save link (google); falls back to the mock */
  @Get('wallet/preview/:kind')
  @RequirePermission('marketing.geo.view', { scope: 'any' })
  async preview(
    @Param('kind') kind: string,
    @Query() query: PassPreviewQueryDto,
  ) {
    if (kind !== 'apple' && kind !== 'google') {
      throw new BadRequestException({
        code: 'GEO_WALLET_KIND_INVALID',
        message: 'kind must be apple or google.',
      });
    }

    const result = await this.wallet.preview(
      kind,
      query.branch_id,
      query.offer_id ?? null,
    );

    if (result.kind === 'apple') {
      return new StreamableFile(result.buffer, {
        type: 'application/vnd.apple.pkpass',
        disposition: `attachment; filename="${result.filename}"`,
        length: result.buffer.length,
      });
    }

    return result;
  }

  /* -------------------------------- providers -------------------------------- */

  @Get('providers')
  @RequirePermission('marketing.provider.manage', { scope: 'any' })
  providers() {
    return this.admin.providers();
  }

  @Post('providers/test')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.provider.manage', { scope: 'any' })
  testSend(
    @Body() dto: TestSendDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.testSend(dto, user);
  }

  /* ------------------------------- subscribers ------------------------------- */

  @Get('subscribers')
  @RequirePermission('marketing.geo.subscribers', { scope: 'any' })
  subscribers(@Query() query: ListSubscribersQueryDto) {
    return this.consent.adminList(query);
  }

  @Get('subscribers/:id')
  @RequirePermission('marketing.geo.subscribers', { scope: 'any' })
  subscriber(@Param('id', ParseUUIDPipe) id: string) {
    return this.consent.adminGet(id);
  }

  @Post('subscribers/:id/withdraw')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.geo.subscribers', { scope: 'any' })
  withdraw(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: WithdrawSubscriberDto,
  ) {
    return this.admin.withdrawSubscriber(id, dto.reason);
  }

  @Delete('subscribers/:id')
  @RequirePermission('marketing.geo.subscribers', { scope: 'any' })
  erase(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.eraseSubscriber(id);
  }

  /* --------------------------------- reports --------------------------------- */

  @Get('report')
  @RequirePermission('marketing.geo.view', { scope: 'any' })
  report(@Query() query: GeoReportQueryDto) {
    return this.reports.summary(query);
  }

  @Get('pings')
  @RequirePermission('marketing.geo.view', { scope: 'any' })
  pings(@Query() query: ListPingsQueryDto) {
    return this.reports.listPings(query);
  }

  @Post('jobs/cleanup')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.geo.manage', { scope: 'any' })
  cleanup() {
    return this.jobs.run();
  }
}
