import {
  Inject,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';

import { PAY_PROVIDERS } from '../payments.constants';

import type { PaymentProvider } from './payment-provider';

/* the installed provider adapters, looked up by code */
@Injectable()
export class ProviderRegistryService {
  constructor(
    @Inject(PAY_PROVIDERS) private readonly providers: PaymentProvider[],
  ) {}

  list(): { code: string; label: string; credential_fields: string[] }[] {
    return this.providers.map((p) => ({
      code: p.code,
      label: p.label,
      credential_fields: p.credentialFields,
    }));
  }

  has(code: string): boolean {
    return this.providers.some((p) => p.code === code);
  }

  get(code: string): PaymentProvider {
    const found = this.providers.find((p) => p.code === code);

    if (!found) {
      throw new UnprocessableEntityException({
        code: 'PAY_PROVIDER_NOT_INSTALLED',
        message: `Payment provider "${code}" is not installed.`,
      });
    }

    return found;
  }
}
