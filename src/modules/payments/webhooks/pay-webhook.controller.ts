import {
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';

import { PayWebhookService } from './pay-webhook.service';

/*
 * PUBLIC endpoint (no JWT): the provider calls it. The only gate is the
 * provider signature of the RAW body (Stripe-Signature). Needs
 * `rawBody: true` in NestFactory.create (see NOTES.md).
 */
@Controller('payments/webhooks')
export class PayWebhookController {
  constructor(private readonly webhooks: PayWebhookService) {}

  @Post(':configId')
  @HttpCode(HttpStatus.OK)
  receive(
    @Param('configId', ParseUUIDPipe) configId: string,
    @Req() req: RawBodyRequest<Request>,
    @Headers('stripe-signature') stripeSignature?: string,
    @Headers('x-signature') xSignature?: string,
  ) {
    return this.webhooks.ingest(
      configId,
      req.rawBody,
      stripeSignature ?? xSignature,
    );
  }
}
