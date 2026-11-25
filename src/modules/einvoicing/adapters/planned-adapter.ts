import { UnprocessableEntityException } from '@nestjs/common';

import { ERR } from '../einvoicing.constants';

import type {
  BuiltDocument,
  EinvoiceAdapter,
  FieldSpec,
  SettingsValidation,
  SubmitResult,
} from './adapter.types';
import type { CountryProfile } from './country-profiles';

/*
 * An "interface_ready" country: the settings screen can describe and SAVE its
 * credentials and config (encrypted, enabled stays false), but nothing is sent.
 * Enabling it, testing the connection and every document operation answer
 * 422 EIN_COUNTRY_NOT_IMPLEMENTED with a message that names the missing
 * integration (see CountryProfile.missing_integration).
 *
 * Replace it by registering a real adapter of the same country (NOTES.md).
 * IntermediaryAdapterBase is the starting point for the accredited-provider
 * countries (FR, IT, TR, AE, CN).
 */
export class PlannedAdapter implements EinvoiceAdapter {
  readonly implemented = false;
  readonly usesIcv = false;
  readonly countryCode: string;
  readonly displayName: string;

  constructor(private readonly profile: CountryProfile) {
    this.countryCode = profile.code;
    this.displayName = profile.name;
  }

  /* public: the settings service uses it for the enable / test-connection answers */
  notImplementedError(): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: ERR.COUNTRY_NOT_IMPLEMENTED,
      message:
        `E-invoicing for ${this.profile.name} cannot be enabled yet: the integration is missing ` +
        `(${this.profile.missing_integration}). Settings can be saved in advance.`,
    });
  }

  requiredCredentialFields(): FieldSpec[] {
    return this.profile.credential_fields;
  }

  configFields(): FieldSpec[] {
    return this.profile.config_fields;
  }

  validateSettings(): SettingsValidation {
    return {
      ok: false,
      errors: [
        {
          field: 'country_code',
          code: ERR.COUNTRY_NOT_IMPLEMENTED,
          message: this.notImplementedError().message,
        },
      ],
    };
  }

  buildDocument(): BuiltDocument {
    throw this.notImplementedError();
  }

  submit(): Promise<SubmitResult> {
    return Promise.reject(this.notImplementedError());
  }
}
