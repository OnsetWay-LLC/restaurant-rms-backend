import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  BadRequestException,
  Param,
  Post,
  Redirect,
} from '@nestjs/common';

import { ConsentsService } from './consents/consents.service';
import { UnsubscribeDto } from './dto/marketing.dto';
import { CHANNELS } from './marketing.constants';
import { WebhooksService } from './webhooks/webhooks.service';

/*
 * No login: these are opened from a customer's phone. Access is by the
 * unguessable token of the message (stored only as a hash) or, for the
 * provider webhooks, by the provider's shared secret.
 */
@Controller('public/unsubscribe')
export class PublicUnsubscribeController {
  constructor(private readonly consents: ConsentsService) {}

  @Get(':token')
  info(@Param('token') token: string) {
    return this.consents.publicInfo(token);
  }

  @Post(':token')
  @HttpCode(HttpStatus.OK)
  execute(@Param('token') token: string, @Body() dto: UnsubscribeDto) {
    return this.consents.executeUnsubscribe(token, dto);
  }
}

@Controller('public/marketing')
export class PublicTrackingController {
  constructor(private readonly webhooks: WebhooksService) {}

  /* click tracking: records the click, then sends the customer on */
  @Get('c/:token')
  @Redirect()
  async click(
    @Param('token') token: string,
  ): Promise<{ url: string; statusCode: number }> {
    return {
      url: await this.webhooks.click(token),
      statusCode: HttpStatus.FOUND,
    };
  }
}

@Controller('marketing/webhooks')
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Post(':channel/:provider')
  @HttpCode(HttpStatus.OK)
  handle(
    @Param('channel') channel: string,
    @Param('provider') provider: string,
    @Headers('x-webhook-secret') secret: string | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    const found = CHANNELS.find((c) => c === channel);

    if (!found) {
      throw new BadRequestException({
        code: 'MKT_CHANNEL_INVALID',
        message: 'The channel must be sms, whatsapp, email or push.',
      });
    }

    return this.webhooks.handle(found, provider, secret, body);
  }
}
