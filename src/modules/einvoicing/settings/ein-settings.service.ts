import {
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import type {
  ConnectionTestResult,
  EinvoiceAdapter,
  FieldSpec,
} from '../adapters/adapter.types';
import { EinvoiceAdapterRegistry } from '../adapters/adapter-registry.service';
import type { AdapterListItem } from '../adapters/adapter-registry.service';
import { metadataOf } from '../adapters/country-profiles';
import type { CountryMetadata } from '../adapters/country-profiles';
import { COUNTRY_TEXTS } from '../adapters/country-texts-i18n';
import type { CountryTextsI18n } from '../adapters/country-texts-i18n';
import { PlannedAdapter } from '../adapters/planned-adapter';
import {
  canEncryptSecrets,
  decryptCredentials,
  encryptCredentials,
  maskSecret,
} from '../common/ein-crypto';
import type { SettingsRow } from '../common/ein-types';
import { EIN_HTTP_CLIENT } from '../common/http-client';
import type { HttpClient } from '../common/http-client';
import type { UpdateCountrySettingsDto } from '../dto/einvoicing.dto';
import { APP, ERR } from '../einvoicing.constants';
import type { Environment } from '../einvoicing.constants';

const EMPTY_TEXTS: CountryTextsI18n = {
  required_from_restaurant_i18n: {},
  legal_dates_i18n: {},
  notes_i18n: {},
};

export interface CountryView extends AdapterListItem, CountryTextsI18n {
  enabled: boolean;
  environment: Environment | null;
  configured: boolean;
  credential_fields: FieldSpec[];
  config_fields: FieldSpec[];
  endpoints: { production: string | null; sandbox: string | null };
}

export interface CredentialStatus {
  key: string;
  set: boolean;
  masked: string | null;
}

export interface SettingsView extends Partial<CountryMetadata> {
  country_code: string;
  display_name: string;
  implemented: boolean;
  status: 'implemented' | 'interface_ready';
  enabled: boolean;
  environment: Environment;
  config: Record<string, unknown>;
  credentials: CredentialStatus[];
  credential_fields: FieldSpec[];
  config_fields: FieldSpec[];
  /* external API URLs: defaults per environment and the one used now */
  endpoints: {
    production: string | null;
    sandbox: string | null;
    effective: string | null;
    overridden: boolean;
  };
  enabled_at: Date | null;
  updated_at: Date | null;
  updated_by: string | null;
}

@Injectable()
export class EinSettingsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly registry: EinvoiceAdapterRegistry,
    @Inject(EIN_HTTP_CLIENT) private readonly http: HttpClient,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  adapterOrThrow(countryCode: string): EinvoiceAdapter {
    const adapter = this.registry.get(countryCode);

    if (!adapter) {
      throw new NotFoundException({
        code: ERR.COUNTRY_UNKNOWN,
        message: `No e-invoicing adapter is registered for ${countryCode}.`,
      });
    }

    return adapter;
  }

  /* 422 EIN_COUNTRY_NOT_IMPLEMENTED that names the missing integration */
  private notImplemented(
    adapter: EinvoiceAdapter,
  ): UnprocessableEntityException {
    if (adapter instanceof PlannedAdapter) return adapter.notImplementedError();

    return new UnprocessableEntityException({
      code: ERR.COUNTRY_NOT_IMPLEMENTED,
      message: `E-invoicing for ${adapter.displayName} is not implemented yet.`,
    });
  }

  async row(countryCode: string): Promise<SettingsRow | null> {
    const row = await this.db()('ein_country_settings')
      .withSchema(APP)
      .where({ country_code: countryCode })
      .select<SettingsRow[]>('*')
      .first();

    return row ?? null;
  }

  credentialsOf(row: SettingsRow | null): Record<string, string> {
    return decryptCredentials(row?.credentials_enc ?? null);
  }

  async listCountries(): Promise<{ items: CountryView[] }> {
    const rows = await this.db()('ein_country_settings')
      .withSchema(APP)
      .select<SettingsRow[]>('*');
    const byCode = new Map(rows.map((r) => [r.country_code, r]));

    return {
      items: this.registry.list().map((item) => {
        const adapter = this.adapterOrThrow(item.country_code);
        const row = byCode.get(item.country_code);

        return {
          ...item,
          /* B43: the free texts in English and Arabic (empty when a country has none) */
          ...(COUNTRY_TEXTS[item.country_code] ?? EMPTY_TEXTS),
          enabled: row?.enabled ?? false,
          environment: row?.environment ?? null,
          configured: row !== undefined,
          credential_fields: adapter.requiredCredentialFields(),
          config_fields: adapter.configFields(),
          endpoints: adapter.endpoints?.() ?? {
            production: null,
            sandbox: null,
          },
        };
      }),
    };
  }

  /* GET /einvoicing/countries/:code: one entry of the list above */
  async getCountry(countryCode: string): Promise<CountryView> {
    const { items } = await this.listCountries();
    const item = items.find((entry) => entry.country_code === countryCode);

    if (!item) {
      throw new NotFoundException({
        code: ERR.COUNTRY_UNKNOWN,
        message: `No e-invoicing adapter is registered for ${countryCode}.`,
      });
    }

    return item;
  }

  private view(
    adapter: EinvoiceAdapter,
    row: SettingsRow | null,
  ): SettingsView {
    const stored = this.credentialsOf(row);
    const fields = adapter.requiredCredentialFields();
    const urls = adapter.endpoints?.() ?? { production: null, sandbox: null };
    const environment = row?.environment ?? 'sandbox';
    const override =
      typeof row?.config?.base_url === 'string' && row.config.base_url.trim()
        ? row.config.base_url.trim()
        : null;

    return {
      country_code: adapter.countryCode,
      display_name: adapter.displayName,
      implemented: adapter.implemented,
      status: adapter.implemented ? 'implemented' : 'interface_ready',
      ...metadataOf(adapter.countryCode),
      enabled: row?.enabled ?? false,
      environment: row?.environment ?? 'sandbox',
      config: row?.config ?? {},
      credentials: fields.map((f) => ({
        key: f.key,
        set: Boolean(stored[f.key]),
        masked: stored[f.key] ? maskSecret(stored[f.key]) : null,
      })),
      credential_fields: fields,
      config_fields: adapter.configFields(),
      endpoints: {
        production: urls.production,
        sandbox: urls.sandbox,
        effective:
          override ??
          (environment === 'production' ? urls.production : urls.sandbox),
        overridden: override !== null,
      },
      enabled_at: row?.enabled_at ?? null,
      updated_at: row?.updated_at ?? null,
      updated_by: row?.updated_by ?? null,
    };
  }

  async get(countryCode: string): Promise<SettingsView> {
    const adapter = this.adapterOrThrow(countryCode);

    return this.view(adapter, await this.row(countryCode));
  }

  async update(
    countryCode: string,
    dto: UpdateCountrySettingsDto,
    userId: string,
  ): Promise<SettingsView> {
    const adapter = this.adapterOrThrow(countryCode);
    const current = await this.row(countryCode);

    /* interface_ready countries: settings can be saved, they can never be enabled */
    if (!adapter.implemented && dto.enabled === true)
      throw this.notImplemented(adapter);

    if (dto.credentials && !canEncryptSecrets()) {
      throw new UnprocessableEntityException({
        code: ERR.SECRET_KEY_MISSING,
        message:
          'EIN_SECRET_KEY (16+ characters) must be set before credentials can be stored.',
      });
    }

    const allowedCredentials = new Set(
      adapter.requiredCredentialFields().map((f) => f.key),
    );
    const credentials = { ...this.credentialsOf(current) };

    for (const [key, value] of Object.entries(dto.credentials ?? {})) {
      if (!allowedCredentials.has(key)) {
        throw new UnprocessableEntityException({
          code: ERR.SETTINGS_INVALID,
          message: `Unknown credential field ${key}.`,
        });
      }

      if (typeof value !== 'string') {
        throw new UnprocessableEntityException({
          code: ERR.SETTINGS_INVALID,
          message: `Credential ${key} must be a string.`,
        });
      }

      if (value.length === 0) delete credentials[key];
      else credentials[key] = value;
    }

    const allowedConfig = new Set(adapter.configFields().map((f) => f.key));
    const config: Record<string, unknown> = { ...(current?.config ?? {}) };

    for (const [key, value] of Object.entries(dto.config ?? {})) {
      if (!adapter.implemented && !allowedConfig.has(key)) {
        throw new UnprocessableEntityException({
          code: ERR.SETTINGS_INVALID,
          message: `Unknown config field ${key} for ${adapter.displayName}.`,
        });
      }

      if (value === null) delete config[key];
      else config[key] = value;
    }

    const enabled = adapter.implemented
      ? (dto.enabled ?? current?.enabled ?? false)
      : false;
    const environment = dto.environment ?? current?.environment ?? 'sandbox';

    if (enabled) {
      const check = adapter.validateSettings(
        { environment, config },
        credentials,
      );

      if (!check.ok) {
        throw new UnprocessableEntityException({
          code: ERR.SETTINGS_INVALID,
          message:
            'The settings are not complete enough to enable e-invoicing.',
          errors: check.errors,
        });
      }
    }

    const wasEnabled = current?.enabled ?? false;
    const values = {
      enabled,
      environment,
      config: JSON.stringify(config),
      credentials_enc:
        Object.keys(credentials).length > 0
          ? encryptCredentials(credentials)
          : null,
      enabled_at:
        enabled && !wasEnabled ? new Date() : (current?.enabled_at ?? null),
      updated_at: new Date(),
      updated_by: userId,
    };

    await this.db().transaction(async (trx) => {
      await trx('ein_country_settings')
        .withSchema(APP)
        .insert({ country_code: countryCode, ...values })
        .onConflict('country_code')
        .merge(values);
      await trx('ein_audit')
        .withSchema(APP)
        .insert({
          country_code: countryCode,
          action: 'settings_updated',
          actor_user_id: userId,
          details: JSON.stringify({
            enabled,
            environment,
            credential_keys_changed: Object.keys(dto.credentials ?? {}),
            config_keys_changed: Object.keys(dto.config ?? {}),
          }),
        });
    });

    return this.get(countryCode);
  }

  /*
   * Merge values that an adapter's own action produced (for example the Saudi
   * onboarding: device key, CSID, progress flags). No adapter validation: the
   * country may be half way through its onboarding. A null value removes the key.
   * The audit line lists the keys, never the values.
   */
  async patchValues(
    countryCode: string,
    patch: {
      credentials?: Record<string, string | null>;
      config?: Record<string, unknown>;
    },
    userId: string,
    action: string,
  ): Promise<void> {
    if (patch.credentials && !canEncryptSecrets()) {
      throw new UnprocessableEntityException({
        code: ERR.SECRET_KEY_MISSING,
        message:
          'EIN_SECRET_KEY (16+ characters) must be set before credentials can be stored.',
      });
    }

    const current = await this.row(countryCode);
    const credentials = { ...this.credentialsOf(current) };

    for (const [key, value] of Object.entries(patch.credentials ?? {})) {
      if (value === null) delete credentials[key];
      else credentials[key] = value;
    }

    const config: Record<string, unknown> = { ...(current?.config ?? {}) };

    for (const [key, value] of Object.entries(patch.config ?? {})) {
      if (value === null) delete config[key];
      else config[key] = value;
    }

    const values = {
      enabled: current?.enabled ?? false,
      environment: current?.environment ?? 'sandbox',
      config: JSON.stringify(config),
      credentials_enc:
        Object.keys(credentials).length > 0
          ? encryptCredentials(credentials)
          : null,
      enabled_at: current?.enabled_at ?? null,
      updated_at: new Date(),
      updated_by: userId,
    };

    await this.db().transaction(async (trx) => {
      await trx('ein_country_settings')
        .withSchema(APP)
        .insert({ country_code: countryCode, ...values })
        .onConflict('country_code')
        .merge(values);
      await trx('ein_audit')
        .withSchema(APP)
        .insert({
          country_code: countryCode,
          action,
          actor_user_id: userId,
          details: JSON.stringify({
            credential_keys_changed: Object.keys(patch.credentials ?? {}),
            config_keys_changed: Object.keys(patch.config ?? {}),
          }),
        });
    });
  }

  async testConnection(countryCode: string): Promise<ConnectionTestResult> {
    const adapter = this.adapterOrThrow(countryCode);

    if (!adapter.implemented) throw this.notImplemented(adapter);

    const row = await this.row(countryCode);
    const credentials = this.credentialsOf(row);
    const settings = {
      environment: row?.environment ?? ('sandbox' as const),
      config: row?.config ?? {},
    };
    const check = adapter.validateSettings(settings, credentials);

    if (!check.ok) {
      return {
        ok: false,
        message: 'The settings are incomplete.',
        details: { errors: check.errors },
      };
    }

    if (!adapter.testConnection) {
      return {
        ok: true,
        message: 'Settings are valid (this adapter has no connection test).',
        details: {},
      };
    }

    return adapter.testConnection({
      document: {
        id: '',
        uuid: '',
        local_number: '',
        kind: 'invoice',
        country_code: countryCode,
        icv: null,
        attempt_no: 0,
        authority_reference: null,
      },
      credentials,
      settings,
      http: this.http,
    });
  }
}
