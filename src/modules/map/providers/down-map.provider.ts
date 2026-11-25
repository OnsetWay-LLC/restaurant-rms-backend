import { Injectable } from '@nestjs/common';

import type { GeocodeResult, MatrixCell } from '../map.types';

import type { IMapProvider } from './map-provider';

/*
 * Test double: a vendor that is always down. Select it as the primary
 * provider to exercise the circuit breaker and the failover (BR-MAP-04)
 * without any network.
 */
@Injectable()
export class DownMapProvider implements IMapProvider {
  readonly code = 'mock_down';
  readonly label = 'Always failing provider (for failover tests)';

  private fail(): Promise<never> {
    return Promise.reject(new Error('mock_down: provider unavailable (503)'));
  }

  geocode(): Promise<GeocodeResult[]> {
    return this.fail();
  }

  reverseGeocode(): Promise<GeocodeResult | null> {
    return this.fail();
  }

  distanceMatrix(): Promise<MatrixCell[][]> {
    return this.fail();
  }

  healthCheck(): Promise<void> {
    return this.fail();
  }
}
