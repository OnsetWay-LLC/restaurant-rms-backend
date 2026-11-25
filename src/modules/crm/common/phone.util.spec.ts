import { callingCodeOf, normalizePhone } from './phone.util';

describe('normalizePhone', () => {
  it('treats national, 00 and + forms as the same number', () => {
    expect(normalizePhone('0791234567')).toBe('+962791234567');
    expect(normalizePhone('+962791234567')).toBe('+962791234567');
    expect(normalizePhone('00962791234567')).toBe('+962791234567');
    expect(normalizePhone('962791234567')).toBe('+962791234567');
    expect(normalizePhone('079 123-4567')).toBe('+962791234567');
  });

  it('converts Arabic-Indic digits', () => {
    expect(normalizePhone('٠٧٩١٢٣٤٥٦٧')).toBe('+962791234567');
  });

  it('uses the given default calling code', () => {
    expect(normalizePhone('0501234567', '966')).toBe('+966501234567');
  });

  it('rejects things that are not phone numbers', () => {
    expect(normalizePhone('abc')).toBeNull();
    expect(normalizePhone('123')).toBeNull();
    expect(normalizePhone('+0123456789')).toBeNull();
    expect(normalizePhone('')).toBeNull();
  });

  it('maps the restaurant country to a calling code', () => {
    expect(callingCodeOf('SA')).toBe('966');
    expect(callingCodeOf('xx')).toBe('962');
    expect(callingCodeOf(null)).toBe('962');
  });
});
