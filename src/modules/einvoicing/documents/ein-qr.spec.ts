import { QR_PLACEHOLDER_PREFIX } from '../einvoicing.constants';

import {
  becameFinal,
  isPlaceholderQr,
  placeholderQr,
  resolveQr,
} from './ein-qr';
import type { QrDocumentInfo } from './ein-qr';

const UUID = '3f1f0a52-8f3c-4a39-9d2b-0e1b9d0c1a11';

function doc(partial: Partial<QrDocumentInfo> = {}): QrDocumentInfo {
  return {
    status: 'pending',
    uuid: UUID,
    qr_payload: null,
    qr_is_final: false,
    ...partial,
  };
}

describe('QR placeholder', () => {
  it('has the documented, deterministic format', () => {
    expect(placeholderQr('JO', 'BR1-2026-000007', UUID)).toBe(
      `${QR_PLACEHOLDER_PREFIX}|JO|BR1-2026-000007|${UUID}`,
    );
    expect(placeholderQr('JO', 'BR1-2026-000007', UUID)).toBe(
      placeholderQr('JO', 'BR1-2026-000007', UUID),
    );
  });

  it('never contains the separator inside a field', () => {
    expect(placeholderQr('JO', 'A|B C', UUID)).toBe(
      `PENDING-EINV|JO|A_B_C|${UUID}`,
    );
  });

  it('is recognisable as a placeholder', () => {
    expect(isPlaceholderQr(placeholderQr('SA', '1', 'x'))).toBe(true);
    expect(isPlaceholderQr('01 0A 5465')).toBe(false);
  });
});

describe('QR resolution', () => {
  it('no document yet: placeholder built from the sale id', () => {
    const state = resolveQr({
      country_code: 'JO',
      local_number: 'BR1-2026-000007',
      source_id: 'sale-1',
      document: null,
    });

    expect(state.is_placeholder).toBe(true);
    expect(state.qr_payload).toBe('PENDING-EINV|JO|BR1-2026-000007|sale-1');
  });

  it('every status except accepted is a placeholder (document uuid)', () => {
    for (const status of [
      'draft',
      'pending',
      'submitted',
      'rejected',
      'failed',
      'cancelled',
    ] as const) {
      const state = resolveQr({
        country_code: 'JO',
        local_number: 'N1',
        source_id: 's',
        document: doc({ status }),
      });

      expect(state.is_placeholder).toBe(true);
      expect(state.qr_payload).toBe(`PENDING-EINV|JO|N1|${UUID}`);
    }
  });

  it('a pre-submission QR that is not final stays a placeholder', () => {
    const state = resolveQr({
      country_code: 'SA',
      local_number: 'N1',
      source_id: 's',
      document: doc({
        status: 'pending',
        qr_payload: 'DRAFTQR',
        qr_is_final: false,
      }),
    });

    expect(state.is_placeholder).toBe(true);
  });

  it('an adapter-final QR counts as real before acceptance (Saudi simplified invoice)', () => {
    const state = resolveQr({
      country_code: 'SA',
      local_number: 'N1',
      source_id: 's',
      document: doc({
        status: 'pending',
        qr_payload: 'ARBTQR==',
        qr_is_final: true,
      }),
    });

    expect(state.is_placeholder).toBe(false);
    expect(state.qr_payload).toBe('ARBTQR==');
  });

  it('accepted: the real QR (also for rows accepted before qr_is_final existed)', () => {
    const state = resolveQr({
      country_code: 'JO',
      local_number: 'N1',
      source_id: 's',
      document: doc({
        status: 'accepted',
        qr_payload: 'REALQR',
        qr_is_final: false,
      }),
    });

    expect(state.is_placeholder).toBe(false);
    expect(state.qr_payload).toBe('REALQR');
  });

  it('accepted by an authority that returns no QR: nothing is printed, never a fake code', () => {
    const state = resolveQr({
      country_code: 'XX',
      local_number: 'N1',
      source_id: 's',
      document: doc({
        status: 'accepted',
        qr_payload: null,
        qr_is_final: true,
      }),
    });

    expect(state.is_placeholder).toBe(false);
    expect(state.qr_payload).toBe('');
  });
});

describe('placeholder -> final flip', () => {
  it('fires once, on acceptance or when the adapter marks the QR final', () => {
    expect(
      becameFinal(
        { status: 'submitted', qr_is_final: false },
        { status: 'accepted', qr_is_final: true },
      ),
    ).toBe(true);
    expect(
      becameFinal(
        { status: 'pending', qr_is_final: false },
        { status: 'pending', qr_is_final: true },
      ),
    ).toBe(true);
    expect(
      becameFinal(
        { status: 'pending', qr_is_final: true },
        { status: 'accepted', qr_is_final: true },
      ),
    ).toBe(false);
    expect(
      becameFinal(
        { status: 'pending', qr_is_final: false },
        { status: 'rejected', qr_is_final: false },
      ),
    ).toBe(false);
  });
});
