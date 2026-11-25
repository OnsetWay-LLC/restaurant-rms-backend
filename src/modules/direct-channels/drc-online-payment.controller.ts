import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';

import { DrcOnlinePaymentService } from './drc-online-payment.service';
import { DrcSession, DrcSessionGuard } from './drc-session.guard';
import type { DrcSessionContext } from './drc.types';

/* N1_PAY: pay a pending_payment order with the provider SDK (3-D Secure) */
@Controller('public')
export class DrcOnlinePaymentController {
  constructor(private readonly payment: DrcOnlinePaymentService) {}

  @Post('direct/orders/:id/online-payment')
  @HttpCode(HttpStatus.OK)
  @UseGuards(DrcSessionGuard)
  start(
    @DrcSession() session: DrcSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.payment.start(id, session);
  }

  @Get('direct/orders/:id/online-payment')
  @UseGuards(DrcSessionGuard)
  state(
    @DrcSession() session: DrcSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.payment.state(id, session);
  }
}
