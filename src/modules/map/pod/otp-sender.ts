import { Injectable, Logger } from '@nestjs/common';

import { maskPhone } from '../map.constants';

export interface OtpMessage {
  phone: string;
  code: string;
  delivery_order_id: string;
}

/*
 * The SMS / WhatsApp gateway that carries the delivery OTP. The built-in
 * implementation only logs (masked phone, never the code); the owner plugs a
 * real gateway by providing another class under MAP_OTP_SENDER.
 */
export interface IMapOtpSender {
  send(message: OtpMessage): Promise<void>;
}

@Injectable()
export class LogMapOtpSender implements IMapOtpSender {
  private readonly logger = new Logger('MapOtpSender');

  send(message: OtpMessage): Promise<void> {
    this.logger.log(
      `delivery OTP for order ${message.delivery_order_id} -> ${maskPhone(message.phone)} (log provider, nothing sent)`,
    );

    return Promise.resolve();
  }
}
