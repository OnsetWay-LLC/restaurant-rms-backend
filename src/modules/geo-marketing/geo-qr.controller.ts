import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';

import { QrSessionService } from '../pos/qr/qr-session.service';
import { SESSION_EXPIRED } from '../pos/qr/qr.constants';
import type { LooseSessionContext } from '../pos/qr/qr.types';

import {
  PhoneRequestDto,
  PhoneVerifyDto,
  SubscribeDto,
  WalletLinksQueryDto,
} from './dto/geo.dto';
import { GeoConsentService } from './geo-consent.service';
import { GeoPublicService } from './geo-public.service';
import { GeoRateLimiter } from './geo-rate-limiter.service';
import { GeoWalletService } from './geo-wallet.service';

const MINUTE = 60_000;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,40}$/;

/*
 * The table QR page, extended (additive, like the service-call routes): the
 * guest who scanned the QR sees the branch offer and the consent card. Same
 * table-session token as /public/qr/s/:sessionToken/...; the branch comes
 * from the table, so the guest cannot opt in "for" another branch.
 */
@Controller('public/qr')
export class GeoQrController {
  constructor(
    private readonly sessions: QrSessionService,
    private readonly pub: GeoPublicService,
    private readonly consent: GeoConsentService,
    private readonly limiter: GeoRateLimiter,
    private readonly wallet: GeoWalletService,
  ) {}

  private async session(
    ip: string,
    token: string,
    write: boolean,
  ): Promise<LooseSessionContext> {
    this.limiter.check(`qr-ip:${ip}`, 240, MINUTE);

    if (!TOKEN_SHAPE.test(token))
      throw new UnauthorizedException(SESSION_EXPIRED);

    this.limiter.check(
      `qr-s:${token}:${write ? 'w' : 'r'}`,
      write ? 20 : 120,
      MINUTE,
    );

    return await this.sessions.requireLoose(token);
  }

  /* offer + consent texts + (if the device sends its token) the current choices */
  @Get('s/:sessionToken/geo')
  async page(
    @Param('sessionToken') token: string,
    @Query('locale') locale: string | undefined,
    @Headers('authorization') auth: string | undefined,
    @Ip() ip: string,
  ) {
    const ctx = await this.session(ip, token, false);
    const fence = await this.pub.fenceById(ctx.table.branch_id);

    return this.pub.branchPage(
      fence,
      await this.consent.optionalSubscriber(auth),
      locale === 'en' ? 'en' : 'ar',
    );
  }

  @Post('s/:sessionToken/geo/subscribe')
  async subscribe(
    @Param('sessionToken') token: string,
    @Body() dto: SubscribeDto,
    @Headers('authorization') auth: string | undefined,
    @Headers('user-agent') userAgent: string | undefined,
    @Ip() ip: string,
  ) {
    const ctx = await this.session(ip, token, true);
    const fence = await this.pub.fenceById(ctx.table.branch_id);

    return this.pub.subscribe(
      dto,
      {
        branchId: fence.branch_id,
        tableId: ctx.table.id,
        source: 'qr_scan',
        ip,
        userAgent: userAgent ?? null,
        existingToken: this.consent.bearer(auth),
      },
      fence,
    );
  }

  /* step 2 of the QR flow: send the verification code (same rules as /public/geo/phone/request) */
  @Post('s/:sessionToken/geo/phone/request')
  @HttpCode(HttpStatus.OK)
  async requestCode(
    @Param('sessionToken') token: string,
    @Body() dto: PhoneRequestDto,
    @Ip() ip: string,
  ) {
    await this.session(ip, token, true);

    return this.consent.requestPhoneCode(dto, ip);
  }

  /* step 3: check the code, get the 15-minute phone proof for geo/subscribe */
  @Post('s/:sessionToken/geo/phone/verify')
  @HttpCode(HttpStatus.OK)
  async verifyCode(
    @Param('sessionToken') token: string,
    @Body() dto: PhoneVerifyDto,
    @Ip() ip: string,
  ) {
    await this.session(ip, token, true);

    return this.consent.verifyPhone(dto, ip);
  }

  /* fresh download links for the device that subscribed at THIS table's branch */
  @Get('s/:sessionToken/geo/wallet-links')
  async walletLinks(
    @Param('sessionToken') token: string,
    @Query() query: WalletLinksQueryDto,
    @Headers('authorization') auth: string | undefined,
    @Ip() ip: string,
  ) {
    const ctx = await this.session(ip, token, false);
    const fence = await this.pub.fenceById(ctx.table.branch_id);
    const sub = await this.consent.authenticate(auth);

    return this.wallet.links(sub, fence, query.offer_id ?? null);
  }
}
