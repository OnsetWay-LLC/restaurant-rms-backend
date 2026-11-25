import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';

import { PassLogDto, PassRegisterDto } from './dto/geo-wallet.dto';
import { GeoPkpassService } from './geo-pkpass.service';
import { GeoRateLimiter } from './geo-rate-limiter.service';

const MINUTE = 60_000;

/*
 * Apple PassKit web service. The pass file carries
 *   webServiceURL = <public_base_url>/api/v1/public/geo/pkws
 * and iOS appends /v1/... to it. Paths and status codes follow Apple's
 * "Adding a Web Service to Update Passes". No staff login: every call that
 * touches one pass is authenticated by "Authorization: ApplePass <token>".
 */
@Controller('public/geo/pkws')
export class GeoPkpassController {
  constructor(
    private readonly service: GeoPkpassService,
    private readonly limiter: GeoRateLimiter,
  ) {}

  /* register a device for a pass: 201 new, 200 already registered */
  @Post('v1/devices/:deviceId/registrations/:passTypeId/:serial')
  async register(
    @Param('deviceId') deviceId: string,
    @Param('passTypeId') passTypeId: string,
    @Param('serial') serial: string,
    @Body() dto: PassRegisterDto,
    @Headers('authorization') auth: string | undefined,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    this.limiter.check(`pkws-ip:${ip}`, 120, MINUTE);

    const outcome = await this.service.register(
      deviceId,
      passTypeId,
      serial,
      auth,
      dto.pushToken,
    );

    res
      .status(outcome === 'created' ? HttpStatus.CREATED : HttpStatus.OK)
      .end();
  }

  @Delete('v1/devices/:deviceId/registrations/:passTypeId/:serial')
  @HttpCode(HttpStatus.OK)
  async unregister(
    @Param('deviceId') deviceId: string,
    @Param('passTypeId') passTypeId: string,
    @Param('serial') serial: string,
    @Headers('authorization') auth: string | undefined,
    @Ip() ip: string,
  ): Promise<void> {
    this.limiter.check(`pkws-ip:${ip}`, 120, MINUTE);

    await this.service.unregister(deviceId, passTypeId, serial, auth);
  }

  /* serial numbers changed since the tag: 200 { serialNumbers, lastUpdated } or 204 */
  @Get('v1/devices/:deviceId/registrations/:passTypeId')
  async changed(
    @Param('deviceId') deviceId: string,
    @Param('passTypeId') passTypeId: string,
    @Query('passesUpdatedSince') since: string | undefined,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    this.limiter.check(`pkws-ip:${ip}`, 120, MINUTE);

    const result = await this.service.serials(deviceId, passTypeId, since);

    if (!result) {
      res.status(HttpStatus.NO_CONTENT).end();

      return;
    }

    res.status(HttpStatus.OK).json(result);
  }

  /* the latest version of one pass: 200 file, 304 not modified */
  @Get('v1/passes/:passTypeId/:serial')
  async latest(
    @Param('passTypeId') passTypeId: string,
    @Param('serial') serial: string,
    @Headers('authorization') auth: string | undefined,
    @Headers('if-modified-since') ifModifiedSince: string | undefined,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    this.limiter.check(`pkws-ip:${ip}`, 120, MINUTE);

    const result = await this.service.latest(
      passTypeId,
      serial,
      auth,
      ifModifiedSince,
    );

    res.setHeader('Last-Modified', result.last_modified.toUTCString());

    if (result.kind === 'not_modified') {
      res.status(HttpStatus.NOT_MODIFIED).end();

      return;
    }

    res
      .status(HttpStatus.OK)
      .setHeader('Content-Type', 'application/vnd.apple.pkpass')
      .setHeader(
        'Content-Disposition',
        `attachment; filename="${result.serial}.pkpass"`,
      )
      .setHeader('Content-Length', String(result.buffer.length))
      .end(result.buffer);
  }

  /* error log lines from the phone */
  @Post('v1/log')
  @HttpCode(HttpStatus.OK)
  async log(
    @Body() dto: PassLogDto,
    @Ip() ip: string,
  ): Promise<Record<string, never>> {
    this.limiter.check(`pkws-ip:${ip}`, 60, MINUTE);

    await this.service.log(dto.logs);

    return {};
  }
}
