import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Ip,
  Post,
} from '@nestjs/common';
import { IsString, MaxLength, MinLength } from 'class-validator';

import { MapRateLimiter } from '../common/map-rate-limiter.service';

import { MapLinkService } from './map-link.service';

export class ResolveMapLinkDto {
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  url!: string;
}

const MINUTE = 60_000;

/*
 * D14: POST /geo/resolve-map-link. PUBLIC on purpose: the customer shop
 * calls it without a token, the admin screens call the same path. It is
 * safe to leave open because the service only ever opens allow-listed Google
 * hosts (see MapLinkService) and each IP gets 20 calls a minute.
 */
@Controller('geo')
export class MapLinkController {
  constructor(
    private readonly links: MapLinkService,
    private readonly limiter: MapRateLimiter,
  ) {}

  @Post('resolve-map-link')
  @HttpCode(HttpStatus.OK)
  resolve(@Body() dto: ResolveMapLinkDto, @Ip() ip: string) {
    this.limiter.check(`resolve-map-link:${ip}`, 20, MINUTE);

    return this.links.resolve(dto.url);
  }
}
