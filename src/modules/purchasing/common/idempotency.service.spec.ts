import { idempotencyHash, requestFingerprint } from './idempotency.service';

describe('idempotency', () => {
  it('hashes per user and scope', () => {
    const a = idempotencyHash('u1', 'pay', 'key-12345');

    expect(a).toHaveLength(64);
    expect(a).toBe(idempotencyHash('u1', 'pay', 'key-12345'));
    expect(a).not.toBe(idempotencyHash('u2', 'pay', 'key-12345'));
    expect(a).not.toBe(idempotencyHash('u1', 'pay-invoice', 'key-12345'));
  });

  it('fingerprints the body', () => {
    expect(requestFingerprint({ a: 1 })).toBe(requestFingerprint({ a: 1 }));
    expect(requestFingerprint({ a: 1 })).not.toBe(requestFingerprint({ a: 2 }));
  });
});
