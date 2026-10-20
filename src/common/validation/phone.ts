import { UnprocessableEntityException } from '@nestjs/common';

/*
 * Pending_Changes B — phone numbers are stored in international form:
 * "+" + country code + number, digits only (E.164), e.g. +962791234567.
 * Spaces, dashes, dots and brackets are removed; a leading "00" becomes
 * "+". Anything else → 422 INVALID_PHONE.
 *
 * undefined stays undefined (not sent); null / "" become null (clear).
 */
const E164 = /^\+[1-9]\d{6,14}$/;

export function normalizePhone(
  value: string | null | undefined,
  field = 'phone',
): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (value === null) {
    return null;
  }

  let phone = value.trim().replace(/[\s\-.()]/g, '');

  if (phone === '') {
    return null;
  }

  if (phone.startsWith('00')) {
    phone = `+${phone.slice(2)}`;
  }

  if (!E164.test(phone)) {
    throw new UnprocessableEntityException({
      code: 'INVALID_PHONE',
      field,
      message:
        'Phone must be in international format: + country code and number, e.g. +962791234567.',
    });
  }

  return phone;
}
