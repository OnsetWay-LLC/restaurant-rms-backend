import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';

import { GeoWebhooksService } from './geo-webhooks.service';

const EMPTY_TWIML =
  '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

function channelOf(value: string): 'sms' | 'whatsapp' {
  if (value === 'sms' || value === 'whatsapp') return value;

  throw new BadRequestException({
    code: 'MKT_CHANNEL_INVALID',
    message: 'The channel must be sms or whatsapp.',
  });
}

/*
 * Vendor-native webhooks (no login; authenticated by the vendor signature).
 * Twilio posts form-encoded data; Meta posts JSON and needs the raw body.
 */
@Controller('public/geo/webhooks')
export class GeoWebhooksController {
  constructor(private readonly webhooks: GeoWebhooksService) {}

  @Post('twilio/:channel/inbound')
  @HttpCode(HttpStatus.OK)
  @Header('Content-Type', 'text/xml')
  async twilioInbound(
    @Param('channel') channel: string,
    @Headers('x-twilio-signature') signature: string | undefined,
    @Body() body: Record<string, unknown>,
  ): Promise<string> {
    await this.webhooks.twilioInbound(channelOf(channel), signature, body);

    return EMPTY_TWIML;
  }

  @Post('twilio/:channel/status')
  @HttpCode(HttpStatus.OK)
  @Header('Content-Type', 'text/xml')
  async twilioStatus(
    @Param('channel') channel: string,
    @Headers('x-twilio-signature') signature: string | undefined,
    @Body() body: Record<string, unknown>,
  ): Promise<string> {
    await this.webhooks.twilioStatus(channelOf(channel), signature, body);

    return EMPTY_TWIML;
  }

  @Get('meta-whatsapp')
  @Header('Content-Type', 'text/plain')
  metaVerify(
    @Query('hub.mode') mode: string | undefined,
    @Query('hub.verify_token') token: string | undefined,
    @Query('hub.challenge') challenge: string | undefined,
  ): Promise<string> {
    return this.webhooks.metaVerify(mode, token, challenge);
  }

  @Post('meta-whatsapp')
  @HttpCode(HttpStatus.OK)
  metaEvent(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-hub-signature-256') signature: string | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    return this.webhooks.metaEvent(signature, req.rawBody, body);
  }
}
