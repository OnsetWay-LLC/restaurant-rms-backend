import type {
  HttpClient,
  HttpRequest,
  HttpResponse,
} from '../common/http-client';

import type {
  AdapterSettings,
  BuiltDocument,
  FieldSpec,
  NeutralInvoice,
  SettingsIssue,
  SubmitContext,
} from './adapter.types';
import { COUNTRY_PROFILES, metadataOf, profileOf } from './country-profiles';
import { IntermediaryAdapterBase } from './intermediary-adapter-base';
import type { ProviderAnswer, ProviderCall } from './intermediary-adapter-base';
import { PlannedAdapter } from './planned-adapter';

const EXPECTED = ['AE', 'CN', 'DE', 'ES', 'FR', 'IT', 'PT', 'TR'];
const MODELS = [
  'direct_api',
  'accredited_intermediary',
  'certified_hardware_or_software',
  'no_open_api',
];

function keys(fields: FieldSpec[]): string[] {
  return fields.map((f) => f.key);
}

describe('interface_ready country profiles', () => {
  it('covers exactly the eight roadmap countries', () => {
    expect(COUNTRY_PROFILES.map((p) => p.code).sort()).toEqual(EXPECTED);
  });

  it('every profile has a valid model, dates with source tags, docs and a missing integration', () => {
    for (const p of COUNTRY_PROFILES) {
      expect(MODELS.includes(p.integration_model)).toBe(true);
      expect(p.required_from_restaurant.length > 0).toBe(true);
      expect(p.legal_dates.length > 0).toBe(true);
      expect(p.docs_urls.length > 0).toBe(true);
      expect(p.notes.length > 0).toBe(true);
      expect(p.missing_integration.length > 10).toBe(true);

      for (const d of p.legal_dates)
        expect(/\[(OFF|SEC|MEM|CONFLICT)\]/.test(d)).toBe(true);
      for (const u of p.docs_urls) expect(u.startsWith('https://')).toBe(true);
    }
  });

  it('field keys are unique per country and live in the right location', () => {
    for (const p of COUNTRY_PROFILES) {
      const all = [...p.credential_fields, ...p.config_fields];

      expect(new Set(keys(all)).size).toBe(all.length);

      for (const f of p.credential_fields) {
        expect(f.location).toBe('credentials');
        expect(f.type === 'secret' || f.type === 'string').toBe(true);
      }

      for (const f of p.config_fields) expect(f.location).toBe('config');
    }
  });

  it('has the fields the product owner named', () => {
    const has = (code: string, key: string): boolean => {
      const p = profileOf(code);

      return p
        ? keys([...p.credential_fields, ...p.config_fields]).includes(key)
        : false;
    };

    expect(has('DE', 'tse_serial')).toBe(true);
    expect(has('PT', 'atcud_series')).toBe(true);
    expect(has('ES', 'certificate_pem')).toBe(true);
    expect(has('IT', 'sdi_channel_code')).toBe(true);
    expect(has('FR', 'pa_id')).toBe(true);
    expect(has('TR', 'integrator_username')).toBe(true);
    expect(has('AE', 'asp_api_key')).toBe(true);
    expect(has('CN', 'provider_name')).toBe(true);
    expect(has('CN', 'provider_base_url')).toBe(true);
  });

  it('intermediary countries ask for a secret', () => {
    for (const p of COUNTRY_PROFILES.filter(
      (c) => c.integration_model === 'accredited_intermediary',
    )) {
      expect(p.credential_fields.some((f) => f.type === 'secret')).toBe(true);
    }
  });

  it('metadata exists for the implemented countries too', () => {
    expect(metadataOf('JO')?.integration_model).toBe('direct_api');
    expect(metadataOf('sa')?.integration_model).toBe('direct_api');
    expect(metadataOf('EG')?.integration_model).toBe('direct_api');
    expect(metadataOf('XX')).toBe(undefined);
  });
});

describe('PlannedAdapter (interface_ready stub)', () => {
  const profile = COUNTRY_PROFILES.find((p) => p.code === 'PT');

  if (!profile) throw new Error('PT profile missing');

  const adapter = new PlannedAdapter(profile);

  it('describes the fields and is not implemented', () => {
    expect(adapter.implemented).toBe(false);
    expect(adapter.countryCode).toBe('PT');
    expect(keys(adapter.configFields()).includes('atcud_series')).toBe(true);
    expect(adapter.requiredCredentialFields().length > 0).toBe(true);
  });

  it('names the missing integration in the 422', () => {
    const error = adapter.notImplementedError();
    const body = error.getResponse() as { code: string; message: string };

    expect(error.getStatus()).toBe(422);
    expect(body.code).toBe('EIN_COUNTRY_NOT_IMPLEMENTED');
    expect(body.message).toContain('ATCUD');
    expect(body.message).toContain('Settings can be saved');
  });

  it('refuses to build and validate', () => {
    expect(() => adapter.buildDocument()).toThrow();
    expect(adapter.validateSettings().ok).toBe(false);
  });
});

/* ---------------------------- IntermediaryAdapterBase ---------------------------- */

class FakeProviderAdapter extends IntermediaryAdapterBase {
  readonly countryCode = 'XX';
  readonly displayName = 'Test country';
  readonly usesIcv = false;

  protected extraCredentialFields(): FieldSpec[] {
    return [];
  }

  protected extraConfigFields(): FieldSpec[] {
    return [
      {
        key: 'tax_id',
        label: 'Tax id',
        location: 'config',
        type: 'string',
        required: true,
      },
    ];
  }

  protected validateCountrySettings(
    settings: AdapterSettings,
  ): SettingsIssue[] {
    return settings.config.tax_id
      ? []
      : [
          {
            field: 'config.tax_id',
            code: 'XX_TAX_ID',
            message: 'tax id missing',
          },
        ];
  }

  buildDocument(input: NeutralInvoice): BuiltDocument {
    return {
      format: 'json',
      content: JSON.stringify({ number: input.local_number }),
      content_type: 'application/json',
      totals: { net: '0', tax: '0', total: '0' },
    };
  }

  protected providerRequest(ctx: SubmitContext): ProviderCall {
    return { path: '/invoices', method: 'POST', body: ctx.built.content };
  }

  protected readProviderAnswer(status: number, body: string): ProviderAnswer {
    if (status === 202) {
      return {
        outcome: 'pending',
        authority_reference: body,
        qr_payload: null,
        messages: [],
      };
    }

    if (status === 200) {
      return {
        outcome: 'accepted',
        authority_reference: body,
        qr_payload: 'QR',
        messages: [],
      };
    }

    return {
      outcome: 'rejected',
      authority_reference: null,
      qr_payload: null,
      messages: [
        { code: 'BAD', message: body, category: null, severity: 'error' },
      ],
    };
  }
}

function ctxWith(http: HttpClient): SubmitContext {
  return {
    document: {
      id: 'd',
      uuid: 'u',
      local_number: 'N-1',
      kind: 'invoice',
      country_code: 'XX',
      icv: null,
      attempt_no: 1,
      authority_reference: null,
    },
    built: {
      format: 'json',
      content: '{"a":1}',
      content_type: 'application/json',
      totals: { net: '0', tax: '0', total: '0' },
    },
    credentials: { provider_api_key: 'k' },
    settings: {
      environment: 'sandbox',
      config: {
        provider_name: 'P',
        provider_base_url: 'https://api.provider.test/',
        tax_id: '1',
      },
    },
    http,
  };
}

function fixed(
  status: number,
  body: string,
  seen: HttpRequest[] = [],
): HttpClient {
  return {
    request(req: HttpRequest): Promise<HttpResponse> {
      seen.push(req);

      return Promise.resolve({ status, body });
    },
  };
}

describe('IntermediaryAdapterBase', () => {
  const adapter = new FakeProviderAdapter();

  it('adds the provider fields to the country fields', () => {
    expect(keys(adapter.requiredCredentialFields())).toEqual([
      'provider_api_key',
    ]);
    expect(keys(adapter.configFields())).toEqual([
      'provider_name',
      'provider_base_url',
      'tax_id',
    ]);
    expect(adapter.implemented).toBe(true);
  });

  it('validates the provider settings and the country rules', () => {
    const empty = adapter.validateSettings(
      { environment: 'sandbox', config: {} },
      {},
    );

    expect(empty.ok).toBe(false);
    expect(empty.errors.map((e) => e.field)).toEqual([
      'credentials.provider_api_key',
      'config.provider_base_url',
      'config.provider_name',
      'config.tax_id',
    ]);
    expect(
      adapter.validateSettings(ctxWith(fixed(200, '')).settings, {
        provider_api_key: 'k',
      }).ok,
    ).toBe(true);
    expect(
      adapter.validateSettings(
        {
          environment: 'sandbox',
          config: {
            provider_name: 'P',
            provider_base_url: 'http://x',
            tax_id: '1',
          },
        },
        { provider_api_key: 'k' },
      ).ok,
    ).toBe(false);
  });

  it('sends to base url + path with the bearer token', async () => {
    const seen: HttpRequest[] = [];
    const result = await adapter.submit(ctxWith(fixed(202, 'ref-1', seen)));

    expect(seen[0].url).toBe('https://api.provider.test/invoices');
    expect(seen[0].headers.Authorization).toBe('Bearer k');
    expect(result.outcome).toBe('pending');
    expect(result.authority_reference).toBe('ref-1');
  });

  it('classifies the http status the same way for every provider', async () => {
    expect((await adapter.submit(ctxWith(fixed(200, 'r')))).outcome).toBe(
      'accepted',
    );
    expect((await adapter.submit(ctxWith(fixed(422, 'bad')))).outcome).toBe(
      'rejected',
    );
    expect((await adapter.submit(ctxWith(fixed(401, '')))).outcome).toBe(
      'transient_error',
    );
    expect((await adapter.submit(ctxWith(fixed(429, '')))).outcome).toBe(
      'transient_error',
    );
    expect((await adapter.submit(ctxWith(fixed(503, '')))).outcome).toBe(
      'transient_error',
    );
  });

  it('turns a network error into transient_error', async () => {
    const down: HttpClient = {
      request(): Promise<HttpResponse> {
        return Promise.reject(new Error('socket hang up'));
      },
    };
    const result = await adapter.submit(ctxWith(down));

    expect(result.outcome).toBe('transient_error');
    expect(result.messages[0].code).toBe('EIN_NETWORK');
  });

  it('without a status hook the answer stays pending and cancel says so', async () => {
    const base = ctxWith(fixed(200, ''));
    const status = await adapter.getStatus({
      ...base,
      document: { ...base.document, authority_reference: 'r' },
    });
    const cancelled = await adapter.cancel(base);

    expect(status.outcome).toBe('pending');
    expect(status.authority_reference).toBe('r');
    expect(cancelled.cancelled).toBe(false);
  });
});
