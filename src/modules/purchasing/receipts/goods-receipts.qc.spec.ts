import { qcStatusOf } from './goods-receipts.service';

describe('qcStatusOf', () => {
  it('passes when nothing is rejected', () => {
    expect(qcStatusOf([{ accepted: '5', rejected: '0' }])).toBe('passed');
  });

  it('is partial when some is accepted and some rejected', () => {
    expect(
      qcStatusOf([
        { accepted: '5', rejected: '1' },
        { accepted: '0', rejected: '0' },
      ]),
    ).toBe('partial');
  });

  it('is rejected when nothing is accepted', () => {
    expect(qcStatusOf([{ accepted: '0', rejected: '3' }])).toBe('rejected');
  });
});
