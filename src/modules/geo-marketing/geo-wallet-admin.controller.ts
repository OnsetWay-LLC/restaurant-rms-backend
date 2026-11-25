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
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { ImageUploadInterceptor } from '../../common/uploads/image-upload.interceptor';

import {
  ListPassesQueryDto,
  ListTestSendsQueryDto,
  LiveQueryDto,
  MessagingTestDto,
  UpsertMessagingDto,
  VoidPassesDto,
  WaitQueryDto,
} from './dto/geo-wallet.dto';
import { GeoMessagingService } from './geo-messaging.service';
import { GeoPassSyncService } from './geo-pass-sync.service';
import { GeoReadinessService } from './geo-readiness.service';
import {
  GeoWalletAssetsService,
  parseAssetKind,
} from './geo-wallet-assets.service';
import type { UploadedPng } from './geo-wallet-assets.service';
import { GeoWalletReadinessService } from './geo-wallet-readiness.service';
import { MAX_ASSET_BYTES } from './geo-wallet.constants';

const ASSET_UPLOAD = ImageUploadInterceptor(MAX_ASSET_BYTES);

/*
 * Staff API added by G1_WALLET_GEO: readiness checks, pass artwork, issued
 * passes (list / void / refresh) and the SMS / WhatsApp settings screen.
 * Same prefix as GeoAdminController (marketing/geo).
 */
@Controller('marketing/geo')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class GeoWalletAdminController {
  constructor(
    private readonly readiness: GeoReadinessService,
    private readonly walletReadiness: GeoWalletReadinessService,
    private readonly assets: GeoWalletAssetsService,
    private readonly sync: GeoPassSyncService,
    private readonly messaging: GeoMessagingService,
  ) {}

  /* ------------------------------- readiness ------------------------------- */

  @Get('readiness')
  @RequirePermission('marketing.geo.view', { scope: 'any' })
  report() {
    return this.readiness.report();
  }

  /* per item pass / fail for Apple and Google; ?live=true also calls Google */
  @Get('wallet/readiness')
  @RequirePermission('marketing.geo.manage', { scope: 'any' })
  async walletReadinessReport(@Query() query: LiveQueryDto) {
    return {
      apple: await this.walletReadiness.apple(),
      google: await this.walletReadiness.google(query.live === true),
    };
  }

  /* ------------------------------ pass artwork ------------------------------ */

  @Get('wallet/assets')
  @RequirePermission('marketing.geo.view', { scope: 'any' })
  listAssets() {
    return this.assets.list();
  }

  /* multipart, field "file" (PNG, up to 1 MB); kind = logo | icon | strip */
  @Put('wallet/assets/:kind')
  @RequirePermission('marketing.geo.manage', { scope: 'any' })
  @UseInterceptors(ASSET_UPLOAD)
  async uploadAsset(
    @Param('kind') kind: string,
    @UploadedFile() file: UploadedPng | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const result = await this.assets.upload(parseAssetKind(kind), file, user);

    return { ...result, pass_refresh: await this.sync.refreshAllSafe() };
  }

  @Delete('wallet/assets/:kind')
  @RequirePermission('marketing.geo.manage', { scope: 'any' })
  async removeAsset(@Param('kind') kind: string) {
    const result = await this.assets.remove(parseAssetKind(kind));

    return { ...result, pass_refresh: await this.sync.refreshAllSafe() };
  }

  /* --------------------------------- passes --------------------------------- */

  @Get('passes')
  @RequirePermission('marketing.geo.passes', { scope: 'any' })
  passes(@Query() query: ListPassesQueryDto) {
    return this.sync.list(query);
  }

  /* every issued pass is marked changed (Apple) and patched (Google) */
  @Post('passes/refresh')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.geo.passes', { scope: 'any' })
  refresh(@Query() query: WaitQueryDto) {
    return this.sync.refreshAll(query.wait === true);
  }

  /* bulk: by offer and / or by subscriber */
  @Post('passes/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.geo.passes', { scope: 'any' })
  voidMany(@Body() dto: VoidPassesDto) {
    return this.sync.voidMany(dto);
  }

  @Post('passes/:id/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.geo.passes', { scope: 'any' })
  voidOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.sync.voidPass(id);
  }

  @Post('passes/:id/reactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.geo.passes', { scope: 'any' })
  reactivate(@Param('id', ParseUUIDPipe) id: string) {
    return this.sync.reactivatePass(id);
  }

  /* ------------------------- SMS / WhatsApp settings ------------------------- */

  @Get('messaging')
  @RequirePermission('marketing.provider.manage', { scope: 'any' })
  messagingOverview() {
    return this.messaging.overview();
  }

  @Put('messaging/:providerCode')
  @RequirePermission('marketing.provider.manage', { scope: 'any' })
  upsertMessaging(
    @Param('providerCode') code: string,
    @Body() dto: UpsertMessagingDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.messaging.upsert(code, dto, user);
  }

  @Post('messaging/:providerCode/deactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.provider.manage', { scope: 'any' })
  deactivateMessaging(
    @Param('providerCode') code: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.messaging.deactivate(code, user);
  }

  @Post('messaging/:providerCode/test')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('marketing.provider.manage', { scope: 'any' })
  testMessaging(
    @Param('providerCode') code: string,
    @Body() dto: MessagingTestDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.messaging.test(code, dto, user);
  }

  @Get('test-sends')
  @RequirePermission('marketing.provider.manage', { scope: 'any' })
  testSends(@Query() query: ListTestSendsQueryDto) {
    return this.messaging.tests(query.limit ?? 20);
  }
}
