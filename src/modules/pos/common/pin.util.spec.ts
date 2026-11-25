import { checkPinStrength } from './pin.util';

describe('checkPinStrength', () => {
  it('accepts 4 to 8 digit PINs that are not guessable', () => {
    expect(checkPinStrength('4821')).toBeNull();
    expect(checkPinStrength('90417356')).toBeNull();
  });

  it('rejects wrong formats', () => {
    expect(checkPinStrength('123')).toBe('format');
    expect(checkPinStrength('123456789')).toBe('format');
    expect(checkPinStrength('12a4')).toBe('format');
    expect(checkPinStrength('')).toBe('format');
  });

  it('rejects repeated digits and sequences', () => {
    expect(checkPinStrength('1111')).toBe('repeated');
    expect(checkPinStrength('1234')).toBe('sequence');
    expect(checkPinStrength('9876')).toBe('sequence');
    expect(checkPinStrength('45678')).toBe('sequence');
  });
});
