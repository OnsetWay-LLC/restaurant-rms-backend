import { Injectable, Logger } from '@nestjs/common';

import { maskPhone, newToken } from '../drc.constants';

/*
 * External providers behind interfaces with SAFE built-in defaults. No
 * network call is made by the defaults. The owner supplies the real SMS /
 * payment-gateway adapters later (see NOTES.md: keys and what to change in
 * direct-channels.module.ts).
 */

/* ---------------- OTP (SMS / WhatsApp) ---------------- */

export interface OtpProvider {
  /* the transactional message with the one-time code */
  send(phone: string, code: string, locale: string): Promise<void>;
  /*
   * A fixed code for non-production tests (env DRC_OTP_FIXED_CODE). null = a
   * random 6-digit code. A real provider returns null always.
   */
  fixedCode(): string | null;
}

/* default: writes a masked log line, never the code, never the full phone */
@Injectable()
export class MockOtpProvider implements OtpProvider {
  private readonly logger = new Logger(MockOtpProvider.name);

  send(phone: string, code: string, locale: string): Promise<void> {
    this.logger.log(
      `[mock otp] ${code.length}-digit code for ${maskPhone(phone)} (${locale}); no SMS gateway is configured`,
    );

    return Promise.resolve();
  }

  fixedCode(): string | null {
    const code = process.env.DRC_OTP_FIXED_CODE;

    if (process.env.NODE_ENV === 'production') return null;

    return code && /^[0-9]{6}$/.test(code) ? code : null;
  }
}

/* ---------------- online payment gateway ---------------- */

export interface ChargeInput {
  amount: string;
  currency: string;
  /* the card token the browser got from the gateway's own script (never a card number) */
  token: string;
  reference: string;
}

export interface ChargeResult {
  status: 'succeeded' | 'declined';
  gateway: string;
  gateway_ref: string | null;
  error_code: string | null;
}

export interface PaymentGateway {
  charge(input: ChargeInput): Promise<ChargeResult>;
  refund(
    gatewayRef: string,
    amount: string,
    currency: string,
  ): Promise<ChargeResult>;
}

/*
 * default: no network. Tokens: "tok_success" (or any token starting with
 * "tok_ok") succeeds, "tok_declined" declines, anything else is invalid.
 */
@Injectable()
export class MockPaymentGateway implements PaymentGateway {
  charge(input: ChargeInput): Promise<ChargeResult> {
    if (input.token === 'tok_success' || input.token.startsWith('tok_ok')) {
      return Promise.resolve({
        status: 'succeeded',
        gateway: 'mock',
        gateway_ref: `mock_${newToken(9)}`,
        error_code: null,
      });
    }

    return Promise.resolve({
      status: 'declined',
      gateway: 'mock',
      gateway_ref: null,
      error_code:
        input.token === 'tok_declined' ? 'card_declined' : 'invalid_token',
    });
  }

  refund(gatewayRef: string): Promise<ChargeResult> {
    return Promise.resolve({
      status: 'succeeded',
      gateway: 'mock',
      gateway_ref: `${gatewayRef}_refund`,
      error_code: null,
    });
  }
}
