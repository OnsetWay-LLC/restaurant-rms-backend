import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Ip,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  StreamableFile,
  UnprocessableEntityException,
} from '@nestjs/common';

import {
  OptoutDto,
  PhoneRequestDto,
  PhoneVerifyDto,
  PingDto,
  SubscribeDto,
  UpdateConsentsDto,
  WalletLinksQueryDto,
} from './dto/geo.dto';
import { GeoConsentService } from './geo-consent.service';
import { GeoPingService } from './geo-ping.service';
import { GeoPublicService } from './geo-public.service';
import { GeoRateLimiter } from './geo-rate-limiter.service';
import { verifyTicket } from './geo-util';
import { GeoWalletService } from './geo-wallet.service';

const MINUTE = 60_000;

function localeOf(value: string | undefined): 'ar' | 'en' {
  return value === 'en' ? 'en' : 'ar';
}

/*
 * PUBLIC endpoints (no staff login). A subscribed device is identified by
 * its device token in "Authorization: Bearer geo_..." (a custom header would
 * need a CORS change). Every call is rate-limited.
 */
@Controller('public/geo')
export class GeoPublicController {
  constructor(
    private readonly pub: GeoPublicService,
    private readonly consent: GeoConsentService,
    private readonly ping: GeoPingService,
    private readonly wallet: GeoWalletService,
    private readonly limiter: GeoRateLimiter,
  ) {}

  @Get('consent-texts')
  async texts(@Ip() ip: string) {
    this.limiter.check(`read-ip:${ip}`, 120, MINUTE);

    return { items: await this.pub.texts() };
  }

  @Get('branches/:code')
  async branch(
    @Param('code') code: string,
    @Query('locale') locale: string | undefined,
    @Headers('authorization') auth: string | undefined,
    @Ip() ip: string,
  ) {
    this.limiter.check(`read-ip:${ip}`, 120, MINUTE);

    const fence = await this.pub.fenceByCode(code);

    return this.pub.branchPage(
      fence,
      await this.consent.optionalSubscriber(auth),
      localeOf(locale),
    );
  }

  /* the contact card the customer saves to the phone */
  @Get('branches/:code/contact.vcf')
  async vcard(
    @Param('code') code: string,
    @Ip() ip: string,
  ): Promise<StreamableFile> {
    this.limiter.check(`read-ip:${ip}`, 60, MINUTE);

    const fence = await this.pub.fenceByCode(code);
    const text = await this.wallet.vcard(fence);
    const body = Buffer.from(text, 'utf8');

    return new StreamableFile(body, {
      type: 'text/vcard; charset=utf-8',
      disposition: `attachment; filename="${fence.code}.vcf"`,
      length: body.length,
    });
  }

  @Post('phone/request')
  @HttpCode(HttpStatus.OK)
  requestCode(@Body() dto: PhoneRequestDto, @Ip() ip: string) {
    return this.consent.requestPhoneCode(dto, ip);
  }

  @Post('phone/verify')
  @HttpCode(HttpStatus.OK)
  verifyCode(@Body() dto: PhoneVerifyDto, @Ip() ip: string) {
    return this.consent.verifyPhone(dto, ip);
  }

  @Post('subscribe')
  async subscribe(
    @Body() dto: SubscribeDto,
    @Headers('authorization') auth: string | undefined,
    @Headers('user-agent') userAgent: string | undefined,
    @Ip() ip: string,
  ) {
    if (!dto.branch_code) {
      throw new UnprocessableEntityException({
        code: 'GEO_BRANCH_REQUIRED',
        message: 'branch_code is required.',
      });
    }

    const fence = await this.pub.fenceByCode(dto.branch_code);

    return this.pub.subscribe(
      dto,
      {
        branchId: fence.branch_id,
        tableId: null,
        source: 'pwa',
        ip,
        userAgent: userAgent ?? null,
        existingToken: this.consent.bearer(auth),
      },
      fence,
    );
  }

  /* ----------------------------- my subscription ----------------------------- */

  @Get('me')
  async me(@Headers('authorization') auth: string | undefined) {
    return this.consent.myState(await this.consent.authenticate(auth));
  }

  @Patch('me/consents')
  async changeConsents(
    @Body() dto: UpdateConsentsDto,
    @Headers('authorization') auth: string | undefined,
    @Headers('user-agent') userAgent: string | undefined,
    @Ip() ip: string,
  ) {
    return this.consent.updateConsents(
      await this.consent.authenticate(auth),
      dto,
      ip,
      userAgent ?? null,
    );
  }

  @Delete('me')
  async eraseMe(@Headers('authorization') auth: string | undefined) {
    const sub = await this.consent.authenticate(auth);

    await this.consent.erase(sub.id, 'customer_request');

    return { erased: true };
  }

  @Get('me/wallet-links')
  async walletLinks(
    @Query() query: WalletLinksQueryDto,
    @Headers('authorization') auth: string | undefined,
  ) {
    const sub = await this.consent.authenticate(auth);

    if (!sub.branch_id) {
      throw new NotFoundException({
        code: 'GEO_BRANCH_NOT_FOUND',
        message: 'No branch is linked to this device.',
      });
    }

    return this.wallet.links(
      sub,
      await this.pub.fenceById(sub.branch_id),
      query.offer_id ?? null,
    );
  }

  /* ----------------------------------- ping ----------------------------------- */

  @Post('ping')
  @HttpCode(HttpStatus.OK)
  async pingLocation(
    @Body() dto: PingDto,
    @Headers('authorization') auth: string | undefined,
    @Ip() ip: string,
  ) {
    return this.ping.ping(await this.consent.authenticate(auth), dto, ip);
  }

  /* ---------------------------------- wallet ---------------------------------- */

  @Get('wallet/apple/:ticket')
  async applePass(
    @Param('ticket') ticket: string,
    @Ip() ip: string,
  ): Promise<StreamableFile> {
    this.limiter.check(`wallet-ip:${ip}`, 30, MINUTE);

    const pass = await this.wallet.applePass(ticket);

    return new StreamableFile(pass.buffer, {
      type: 'application/vnd.apple.pkpass',
      disposition: `attachment; filename="${pass.filename}"`,
      length: pass.buffer.length,
    });
  }

  @Get('wallet/google/:ticket')
  googleLink(@Param('ticket') ticket: string, @Ip() ip: string) {
    this.limiter.check(`wallet-ip:${ip}`, 30, MINUTE);

    return this.wallet.googleLink(ticket);
  }

  /* --------------------------------- opt-out --------------------------------- */

  @Get('optout/:ticket')
  async optoutInfo(@Param('ticket') ticket: string, @Ip() ip: string) {
    this.limiter.check(`optout-ip:${ip}`, 60, MINUTE);

    const sub = await this.subscriberOf(ticket);

    return this.consent.myState(sub);
  }

  @Post('optout/:ticket')
  @HttpCode(HttpStatus.OK)
  async optout(
    @Param('ticket') ticket: string,
    @Body() dto: OptoutDto,
    @Ip() ip: string,
  ) {
    this.limiter.check(`optout-ip:${ip}`, 30, MINUTE);

    const sub = await this.subscriberOf(ticket);
    const channels =
      dto.scope === 'channels' && dto.channels && dto.channels.length > 0
        ? dto.channels
        : 'all';
    const done = await this.consent.optOut(sub, channels, 'unsubscribe_link');

    return { done: true, withdrawn: done.withdrawn };
  }

  private async subscriberOf(ticket: string) {
    const payload = verifyTicket(ticket, 'opt');

    if (!payload) {
      throw new NotFoundException({
        code: 'UNSUBSCRIBE_TOKEN_NOT_FOUND',
        message: 'The link is not valid.',
      });
    }

    const sub = await this.consent.bySubscriberId(payload.s);

    if (sub.erased_at) {
      throw new NotFoundException({
        code: 'UNSUBSCRIBE_TOKEN_NOT_FOUND',
        message: 'The link is not valid.',
      });
    }

    return sub;
  }
}
