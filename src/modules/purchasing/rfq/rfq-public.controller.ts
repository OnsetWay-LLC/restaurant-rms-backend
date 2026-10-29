import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';

import { PublicRfqQuoteDto } from './dto/public-rfq-quote.dto';
import { RfqInvitationsService } from './rfq-invitations.service';

/*
 * PUBLIC (no JWT): the supplier opens the personal link from the email.
 * The token is the credential; it expires and is stored only as a hash.
 */
@Controller('public/rfq-responses')
export class RfqPublicController {
  constructor(private readonly invitations: RfqInvitationsService) {}

  @Get(':token')
  view(@Param('token') token: string): Promise<Record<string, unknown>> {
    return this.invitations.publicView(token);
  }

  @Post(':token')
  @HttpCode(HttpStatus.OK)
  respond(
    @Param('token') token: string,
    @Body() dto: PublicRfqQuoteDto,
  ): Promise<{ ok: true }> {
    return this.invitations.publicRespond(token, dto);
  }
}
