import {
  Body,
  Controller,
  Delete,
  Get,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  UnauthorizedException,
} from '@nestjs/common';

import { QrRateLimiter } from '../pos/qr/qr-rate-limiter.service';
import { QrRequestsService } from '../pos/qr/qr-requests.service';
import { QrSessionService } from '../pos/qr/qr-session.service';
import { SESSION_EXPIRED } from '../pos/qr/qr.constants';
import type { LooseSessionContext } from '../pos/qr/qr.types';

import { DrcServiceCallsService } from './drc-service-calls.service';
import { CreateServiceCallDto } from './dto/drc-service.dto';

const MINUTE = 60_000;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,40}$/;

/*
 * The table QR page, extended (additive): the "what do you need?" panel.
 * Same table-session token as /public/qr/s/:sessionToken/... (which keeps
 * working untouched).
 */
@Controller('public/qr')
export class DrcQrPublicController {
  constructor(
    private readonly sessions: QrSessionService,
    private readonly limiter: QrRateLimiter,
    private readonly requests: QrRequestsService,
    private readonly service: DrcServiceCallsService,
  ) {}

  private async session(
    ip: string,
    token: string,
    write: boolean,
  ): Promise<LooseSessionContext> {
    this.limiter.check(`ip:${ip}`, 240, MINUTE);

    if (!TOKEN_SHAPE.test(token))
      throw new UnauthorizedException(SESSION_EXPIRED);

    this.limiter.check(
      `s:${token}:svc${write ? 'w' : 'r'}`,
      write ? 40 : 120,
      MINUTE,
    );

    return this.sessions.requireLoose(token);
  }

  @Get('s/:sessionToken/service-catalog')
  async catalog(@Param('sessionToken') token: string, @Ip() ip: string) {
    return this.service.guestCatalog(await this.session(ip, token, false));
  }

  @Get('s/:sessionToken/service-calls')
  async list(@Param('sessionToken') token: string, @Ip() ip: string) {
    const ctx = await this.session(ip, token, false);

    return {
      table: { id: ctx.table.id, code: ctx.table.code },
      calls: await this.service.activeForTable(ctx.table.id),
    };
  }

  @Post('s/:sessionToken/service-calls')
  async create(
    @Param('sessionToken') token: string,
    @Body() dto: CreateServiceCallDto,
    @Ip() ip: string,
  ) {
    const ctx = await this.session(ip, token, true);

    this.limiter.check(`svc:${ctx.session.id}`, 10, MINUTE);

    return this.service.create(ctx, dto);
  }

  @Delete('s/:sessionToken/service-calls/:requestId')
  async cancel(
    @Param('sessionToken') token: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Ip() ip: string,
  ) {
    return this.requests.cancel(await this.session(ip, token, true), requestId);
  }
}
