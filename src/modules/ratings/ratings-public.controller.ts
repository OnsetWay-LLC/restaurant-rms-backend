import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';

import { SubmitRatingDto } from './dto/ratings.dto';
import { RatingChannelsService } from './ratings-channels.service';
import type { RtgDrcSession } from './ratings-channels.service';
import { RatingLinksService } from './ratings-links.service';
import { RatingsLimiter } from './ratings-limiter';
import {
  RtgDrcSessionGuard,
  RtgDrcSessionParam,
} from './rtg-drc-session.guard';

const TEN_MINUTES = 10 * 60 * 1000;

/*
 * PUBLIC rating endpoints (no staff JWT). The context (order, branch, waiter,
 * time) always comes from the server, never from the body.
 *  - receipt link / QR / SMS:  GET|POST ratings/public/:token
 *  - table QR session:          GET|POST ratings/public/qr/:session
 *  - DRC web / app order:       GET|POST ratings/public/direct/orders/:drcOrderId  (Bearer drc_...)
 */
@Controller('ratings/public')
export class RatingsPublicController {
  constructor(
    private readonly links: RatingLinksService,
    private readonly channels: RatingChannelsService,
    private readonly limiter: RatingsLimiter,
  ) {}

  @Get('qr/:session')
  qrForm(@Param('session') session: string, @Ip() ip: string) {
    this.limiter.check(`form:${ip}`, 60, TEN_MINUTES);

    return this.channels.qrForm(session);
  }

  @Post('qr/:session')
  @HttpCode(HttpStatus.CREATED)
  qrSubmit(
    @Param('session') session: string,
    @Body() dto: SubmitRatingDto,
    @Ip() ip: string,
  ) {
    this.limiter.check(`submit:${ip}`, 20, TEN_MINUTES);

    return this.channels.qrSubmit(session, dto, ip);
  }

  @Get('direct/orders/:drcOrderId')
  @UseGuards(RtgDrcSessionGuard)
  directForm(
    @Param('drcOrderId', ParseUUIDPipe) drcOrderId: string,
    @RtgDrcSessionParam() session: RtgDrcSession,
    @Ip() ip: string,
  ) {
    this.limiter.check(`form:${ip}`, 60, TEN_MINUTES);

    return this.channels.directForm(drcOrderId, session);
  }

  @Post('direct/orders/:drcOrderId')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(RtgDrcSessionGuard)
  directSubmit(
    @Param('drcOrderId', ParseUUIDPipe) drcOrderId: string,
    @RtgDrcSessionParam() session: RtgDrcSession,
    @Body() dto: SubmitRatingDto,
    @Ip() ip: string,
  ) {
    this.limiter.check(`submit:${ip}`, 20, TEN_MINUTES);

    return this.channels.directSubmit(drcOrderId, session, dto, ip);
  }

  @Get(':token')
  form(@Param('token') token: string, @Ip() ip: string) {
    this.limiter.check(`form:${ip}`, 60, TEN_MINUTES);

    return this.links.formFor(token);
  }

  @Post(':token')
  @HttpCode(HttpStatus.CREATED)
  submit(
    @Param('token') token: string,
    @Body() dto: SubmitRatingDto,
    @Ip() ip: string,
  ) {
    this.limiter.check(`submit:${ip}`, 20, TEN_MINUTES);

    return this.channels.tokenSubmit(token, dto, ip);
  }
}
