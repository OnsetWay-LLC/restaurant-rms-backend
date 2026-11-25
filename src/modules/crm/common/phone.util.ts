/*
 * CRM — phone numbers are stored in E.164 ("+962791234567") so that
 * "0791234567" and "+962791234567" are the same customer.
 */

/* ISO country → international calling code (restaurant default country). */
const CALLING_CODES: Record<string, string> = {
  JO: '962',
  SA: '966',
  AE: '971',
  KW: '965',
  QA: '974',
  BH: '973',
  OM: '968',
  LB: '961',
  SY: '963',
  IQ: '964',
  PS: '970',
  EG: '20',
  TR: '90',
  GB: '44',
  US: '1',
};

const DEFAULT_CALLING_CODE = '962';

export function callingCodeOf(countryCode: string | null | undefined): string {
  if (!countryCode) {
    return DEFAULT_CALLING_CODE;
  }
  return CALLING_CODES[countryCode.toUpperCase()] ?? DEFAULT_CALLING_CODE;
}

/*
 * Returns the E.164 number, or null when the input cannot be one.
 * Accepts: "+9627…", "009627…", "07…" (national, leading 0) and
 * "9627…" (country code without +). Arabic-Indic digits are converted.
 */
export function normalizePhone(
  input: string,
  defaultCallingCode: string = DEFAULT_CALLING_CODE,
): string | null {
  const ascii = input
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));

  const cleaned = ascii.replace(/[\s\-().]/g, '');

  if (!/^\+?\d+$/.test(cleaned)) {
    return null;
  }

  let digits: string;

  if (cleaned.startsWith('+')) {
    digits = cleaned.slice(1);
  } else if (cleaned.startsWith('00')) {
    digits = cleaned.slice(2);
  } else if (cleaned.startsWith('0')) {
    digits = defaultCallingCode + cleaned.replace(/^0+/, '');
  } else if (cleaned.startsWith(defaultCallingCode)) {
    digits = cleaned;
  } else {
    /* a bare national number without the leading zero (e.g. 791234567) */
    digits = defaultCallingCode + cleaned;
  }

  if (!/^[1-9]\d{7,14}$/.test(digits)) {
    return null;
  }

  return `+${digits}`;
}
