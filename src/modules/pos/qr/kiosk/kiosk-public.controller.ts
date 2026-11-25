import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';

import { TerminalsService } from '../../terminals/terminals.service';
import type { TerminalRow } from '../../terminals/terminals.service';
import { QrRateLimiter } from '../qr-rate-limiter.service';

import { CreateKioskOrderDto, RetryKioskPaymentDto } from './dto/kiosk.dto';
import { KioskService } from './kiosk.service';

const MINUTE = 60_000;

/*
 * PUBLIC kiosk API: no JWT. The kiosk screen is a POS terminal of kind
 * "kiosk" and sends its secret device token in the X-Device-Token header
 * (the token is shown once when the terminal is registered:
 * POST /pos/terminals { kind: "kiosk" }). A wrong / revoked token is
 * 401 KIOSK_DEVICE_INVALID.
 */
@Controller('public/kiosk')
export class KioskPublicController {
  constructor(
    private readonly terminals: TerminalsService,
    private readonly kiosk: KioskService,
    private readonly limiter: QrRateLimiter,
  ) {}

  private async device(
    token: string | undefined,
    ip: string,
    kind: string,
    limit: number,
  ): Promise<TerminalRow> {
    this.limiter.check(`ip:${ip}:kiosk`, 300, MINUTE);

    const terminal = await this.terminals.authenticateKiosk(token);

    this.limiter.check(`kiosk:${terminal.id}:${kind}`, limit, MINUTE);

    return terminal;
  }

  @Get('setup')
  async setup(
    @Headers('x-device-token') token: string | undefined,
    @Ip() ip: string,
  ) {
    const terminal = await this.device(token, ip, 'setup', 30);

    await this.terminals.touch(terminal.id, ip);

    return this.kiosk.setup(terminal);
  }

  @Post('orders')
  async createOrder(
    @Headers('x-device-token') token: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() dto: CreateKioskOrderDto,
    @Ip() ip: string,
  ) {
    const terminal = await this.device(token, ip, 'create', 20);

    return this.kiosk.createOrder(
      terminal,
      dto,
      idempotencyKey ? idempotencyKey.slice(0, 64) : undefined,
    );
  }

  @Get('orders/:id')
  async getOrder(
    @Headers('x-device-token') token: string | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Ip() ip: string,
  ) {
    return this.kiosk.getOrder(await this.device(token, ip, 'read', 150), id);
  }

  @Post('orders/:id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancel(
    @Headers('x-device-token') token: string | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Ip() ip: string,
  ) {
    return this.kiosk.cancel(await this.device(token, ip, 'write', 30), id);
  }

  @Post('orders/:id/retry-payment')
  @HttpCode(HttpStatus.OK)
  async retry(
    @Headers('x-device-token') token: string | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RetryKioskPaymentDto,
    @Ip() ip: string,
  ) {
    return this.kiosk.retryPayment(
      await this.device(token, ip, 'write', 30),
      id,
      dto,
    );
  }
}
