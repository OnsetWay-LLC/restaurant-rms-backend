import {
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import {
  canEncryptSecrets,
  decryptJson,
  decryptSecret,
  encryptJson,
  encryptSecret,
  maskSecret,
} from '../common/pay-crypto';
import type {
  CreateProviderConfigDto,
  UpdateProviderConfigDto,
} from '../dto/pay.dto';
import { APP, errorMessage } from '../payments.constants';
import type { ProviderConfigRow } from '../payments.types';
import type { ProviderRuntimeConfig } from '../providers/payment-provider';
import { ProviderRegistryService } from '../providers/provider-registry.service';

export interface ProviderConfigView {
  id: string;
  provider_code: string;
  branch_id: string | null;
  display_name: string;
  enabled: boolean;
  mode: string;
  default_currency: string | null;
  capture_method: string;
  settings: Record<string, unknown>;
  publishable_key: string | null;
  has_secret_key: boolean;
  secret_key_hint: string | null;
  has_webhook_secret: boolean;
  last_test_at: Date | null;
  last_test_ok: boolean | null;
  last_test_message: string | null;
  webhook_path: string;
  created_at: Date;
  updated_at: Date | null;
}

@Injectable()
export class PayConfigService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly registry: ProviderRegistryService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------------- views ---------------- */

  private view(row: ProviderConfigRow): ProviderConfigView {
    let hint: string | null = null;

    if (row.credentials_enc && canEncryptSecrets()) {
      try {
        const secret = decryptJson(row.credentials_enc).secret_key;

        hint = secret ? maskSecret(secret) : null;
      } catch {
        hint = null;
      }
    }

    return {
      id: row.id,
      provider_code: row.provider_code,
      branch_id: row.branch_id,
      display_name: row.display_name,
      enabled: row.enabled,
      mode: row.mode,
      default_currency: row.default_currency,
      capture_method: row.capture_method,
      settings: row.settings,
      publishable_key: row.publishable_key,
      has_secret_key: row.credentials_enc !== null,
      secret_key_hint: hint,
      has_webhook_secret: row.webhook_secret_enc !== null,
      last_test_at: row.last_test_at,
      last_test_ok: row.last_test_ok,
      last_test_message: row.last_test_message,
      webhook_path: `/api/v1/payments/webhooks/${row.id}`,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  providers() {
    return { items: this.registry.list() };
  }

  async list(): Promise<{ items: ProviderConfigView[] }> {
    const rows = await this.db()('pay_provider_configs')
      .withSchema(APP)
      .orderBy('created_at')
      .select<ProviderConfigRow[]>('*');

    return { items: rows.map((r) => this.view(r)) };
  }

  async getRow(id: string): Promise<ProviderConfigRow> {
    const row = await this.db()('pay_provider_configs')
      .withSchema(APP)
      .where({ id })
      .select<ProviderConfigRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'PAY_CONFIG_NOT_FOUND',
        message: 'Payment provider config was not found.',
      });
    }

    return row;
  }

  async get(id: string): Promise<ProviderConfigView> {
    return this.view(await this.getRow(id));
  }

  /* ---------------- writes ---------------- */

  private assertCanStoreSecrets(): void {
    if (!canEncryptSecrets()) {
      throw new ServiceUnavailableException({
        code: 'PAY_SECRET_KEY_MISSING',
        message:
          'PAY_SECRET_KEY (16+ characters) is not set in the server configuration (.env).',
      });
    }
  }

  async create(
    dto: CreateProviderConfigDto,
    userId: string,
  ): Promise<ProviderConfigView> {
    this.registry.get(dto.provider_code);

    const hasSecrets = Boolean(dto.secret_key ?? dto.webhook_secret);

    if (hasSecrets) this.assertCanStoreSecrets();

    const dup = await this.db()('pay_provider_configs')
      .withSchema(APP)
      .where({ provider_code: dto.provider_code })
      .andWhere((q) => {
        if (dto.branch_id) void q.where({ branch_id: dto.branch_id });
        else void q.whereNull('branch_id');
      })
      .select<{ id: string }[]>('id')
      .first();

    if (dup) {
      throw new ConflictException({
        code: 'PAY_CONFIG_EXISTS',
        message: 'This provider is already configured for that scope.',
      });
    }

    const [row] = await this.db()('pay_provider_configs')
      .withSchema(APP)
      .insert({
        provider_code: dto.provider_code,
        branch_id: dto.branch_id ?? null,
        display_name: dto.display_name,
        enabled: false,
        mode: dto.mode ?? 'test',
        default_currency: dto.default_currency
          ? dto.default_currency.toUpperCase()
          : null,
        capture_method: dto.capture_method ?? 'automatic',
        settings: JSON.stringify(dto.settings ?? {}),
        publishable_key: dto.publishable_key ?? null,
        credentials_enc: dto.secret_key
          ? encryptJson({ secret_key: dto.secret_key })
          : null,
        webhook_secret_enc: dto.webhook_secret
          ? encryptSecret(dto.webhook_secret)
          : null,
        created_by: userId,
      })
      .returning<ProviderConfigRow[]>('*');

    return this.view(row);
  }

  async update(
    id: string,
    dto: UpdateProviderConfigDto,
    userId: string,
  ): Promise<ProviderConfigView> {
    const current = await this.getRow(id);
    const patch: Record<string, unknown> = {};

    if (dto.secret_key !== undefined || dto.webhook_secret !== undefined)
      this.assertCanStoreSecrets();

    if (dto.display_name !== undefined) patch.display_name = dto.display_name;
    if (dto.mode !== undefined) patch.mode = dto.mode;
    if (dto.capture_method !== undefined)
      patch.capture_method = dto.capture_method;
    if (dto.default_currency !== undefined)
      patch.default_currency = dto.default_currency.toUpperCase();
    if (dto.settings !== undefined)
      patch.settings = JSON.stringify(dto.settings);
    if (dto.publishable_key !== undefined)
      patch.publishable_key = dto.publishable_key;
    if (dto.secret_key !== undefined)
      patch.credentials_enc = encryptJson({ secret_key: dto.secret_key });
    if (dto.webhook_secret !== undefined)
      patch.webhook_secret_enc = encryptSecret(dto.webhook_secret);

    if (Object.keys(patch).length === 0) return this.view(current);

    /* new keys or another mode must be tested again */
    patch.last_test_ok = null;
    patch.last_test_at = null;
    patch.last_test_message = null;

    if (
      current.enabled &&
      (dto.mode !== undefined || dto.secret_key !== undefined)
    ) {
      patch.enabled = false;
    }

    await this.db()('pay_provider_configs')
      .withSchema(APP)
      .where({ id })
      .update({ ...patch, updated_by: userId, updated_at: new Date() });

    return this.get(id);
  }

  async setEnabled(
    id: string,
    enabled: boolean,
    userId: string,
  ): Promise<ProviderConfigView> {
    const row = await this.getRow(id);

    if (enabled) {
      if (
        row.provider_code === 'mock' &&
        process.env.NODE_ENV === 'production'
      ) {
        throw new UnprocessableEntityException({
          code: 'PAY_MOCK_NOT_ALLOWED_IN_PRODUCTION',
          message: 'The mock provider cannot be enabled in production.',
        });
      }

      if (row.provider_code !== 'mock' && !row.credentials_enc) {
        throw new UnprocessableEntityException({
          code: 'PAY_PROVIDER_KEYS_MISSING',
          message: 'Set the provider secret key before enabling it.',
        });
      }

      if (row.provider_code !== 'mock' && row.last_test_ok !== true) {
        throw new UnprocessableEntityException({
          code: 'PAY_PROVIDER_NOT_TESTED',
          message:
            'Run a successful connection test before enabling the provider.',
        });
      }
    }

    await this.db()('pay_provider_configs')
      .withSchema(APP)
      .where({ id })
      .update({ enabled, updated_by: userId, updated_at: new Date() });

    return this.get(id);
  }

  async remove(id: string): Promise<void> {
    const used = await this.db()('pay_intents')
      .withSchema(APP)
      .where({ config_id: id })
      .select<{ id: string }[]>('id')
      .first();

    if (used) {
      throw new ConflictException({
        code: 'PAY_CONFIG_IN_USE',
        message: 'This config has payments; disable it instead of deleting it.',
      });
    }

    const count = await this.db()('pay_provider_configs')
      .withSchema(APP)
      .where({ id })
      .del();

    if (count === 0) {
      throw new NotFoundException({
        code: 'PAY_CONFIG_NOT_FOUND',
        message: 'Payment provider config was not found.',
      });
    }
  }

  async test(
    id: string,
    userId: string,
  ): Promise<{ ok: boolean; message: string }> {
    const row = await this.getRow(id);
    const provider = this.registry.get(row.provider_code);
    const result = await provider.testConnection(this.runtimeOf(row));

    await this.db()('pay_provider_configs')
      .withSchema(APP)
      .where({ id })
      .update({
        last_test_at: new Date(),
        last_test_ok: result.ok,
        last_test_message: result.message.slice(0, 300),
        updated_by: userId,
        updated_at: new Date(),
      });

    return result;
  }

  /* ---------------- runtime ---------------- */

  runtimeOf(row: ProviderConfigRow): ProviderRuntimeConfig {
    let secretKey: string | null = null;
    let webhookSecret: string | null = null;

    try {
      secretKey = row.credentials_enc
        ? (decryptJson(row.credentials_enc).secret_key ?? null)
        : null;
      webhookSecret = row.webhook_secret_enc
        ? decryptSecret(row.webhook_secret_enc)
        : null;
    } catch (error) {
      throw new ServiceUnavailableException({
        code: 'PAY_SECRET_DECRYPT_FAILED',
        message: `The stored provider keys cannot be read (check PAY_SECRET_KEY): ${errorMessage(error)}`,
      });
    }

    return {
      id: row.id,
      provider_code: row.provider_code,
      mode: row.mode,
      secret_key: secretKey,
      publishable_key: row.publishable_key,
      webhook_secret: webhookSecret,
      default_currency: row.default_currency,
      capture_method: row.capture_method,
      settings: row.settings,
    };
  }

  /*
   * The enabled config that serves a branch: the branch's own first, else
   * the global one (branch_id null). providerCode narrows to one provider.
   */
  async resolveEnabled(
    branchId: string | null,
    providerCode?: string,
  ): Promise<ProviderConfigRow> {
    const query = this.db()('pay_provider_configs')
      .withSchema(APP)
      .where({ enabled: true });

    if (providerCode) void query.andWhere({ provider_code: providerCode });

    const rows = await query
      .andWhere((q) => {
        if (branchId)
          void q.where({ branch_id: branchId }).orWhereNull('branch_id');
        else void q.whereNull('branch_id');
      })
      .select<ProviderConfigRow[]>('*');

    const own = rows.find(
      (r) => r.branch_id !== null && r.branch_id === branchId,
    );
    const picked = own ?? rows[0];

    if (!picked) {
      throw new UnprocessableEntityException({
        code: 'PAY_NO_PROVIDER',
        message: 'No enabled payment provider is configured for this branch.',
      });
    }

    return picked;
  }
}
