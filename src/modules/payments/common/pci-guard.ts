import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Request } from 'express';

const FORBIDDEN_KEYS =
  /^(cvv|cvv2|cvc|cvc2|card_?number|pan|card_?no|security_?code)$/i;
const DIGIT_RUN = /(?:\d[ -]?){13,19}/g;
const MAX_DEPTH = 8;
const UUID_TEXT =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_TEXT = /^\d{4}-\d{2}-\d{2}([T ][0-9:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;

  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;

    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }

    sum += d;
    double = !double;
  }

  return sum % 10 === 0;
}

/* true when the text contains a card number (13-19 digits that pass Luhn) */
export function textHasPan(text: string): boolean {
  if (UUID_TEXT.test(text) || ISO_DATE_TEXT.test(text)) return false;

  const runs = text.match(DIGIT_RUN);

  if (!runs) return false;

  return runs.some((run) => {
    const digits = run.replace(/[^0-9]/g, '');

    return digits.length >= 13 && digits.length <= 19 && luhn(digits);
  });
}

/* true when a value (any depth) holds a card number or a CVV-like key */
export function containsCardData(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return false;

  if (typeof value === 'string') return textHasPan(value);
  if (typeof value === 'number') return textHasPan(String(Math.trunc(value)));

  if (Array.isArray(value)) {
    return value.some((v) => containsCardData(v, depth + 1));
  }

  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).some(
      ([key, v]) => FORBIDDEN_KEYS.test(key) || containsCardData(v, depth + 1),
    );
  }

  return false;
}

/*
 * FR-PAY-017 / BR-PAY-02: the backend never receives or stores a PAN or CVV.
 * The browser / terminal talks to the provider and sends only a token
 * (payment method id). Any request that carries a card number is refused
 * before it reaches a service (and before it can be logged).
 */
@Injectable()
export class PciGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();

    if (containsCardData(req.body) || containsCardData(req.query)) {
      throw new UnprocessableEntityException({
        code: 'PAY_PCI_CARD_DATA_REJECTED',
        message:
          'Card numbers and security codes must never be sent to this server; send the provider token instead.',
      });
    }

    return true;
  }
}
