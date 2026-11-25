import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import type { ProviderConfigRow } from '../common/mkt-types';
import {
  canEncryptSecrets,
  decryptSecret,
  encryptSecret,
  sha256Hex,
} from '../common/mkt-util';
import type {
  CreateProviderConfigDto,
  UpdateProviderConfigDto,
} from '../dto/marketing.dto';
import { APP } from '../marketing.constants';
import type { MessageChannel } from '../marketing.constants';

import { MessageProviderRegistry } from './provider-registry.service';

/* the row without anything secret: what the API returns */
export type PublicProviderConfig = Omit<
  ProviderConfigRow,
  'credentials_enc' | 'webhook_secret_hash'
> & {
  has_credentials: boolean;
  has_webhook_secret: boolean;
  implemented: boolean;
};

@Injectable()
export class ProviderConfigsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly registry: MessageProviderRegistry,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private toPublic(row: ProviderConfigRow): PublicProviderConfig {
    const { credentials_enc, webhook_secret_hash, ...rest } = row;

    return {
      ...rest,
      has_credentials: credentials_enc !== null,
      has_webhook_secret: webhook_secret_hash !== null,
      implemented: this.registry.get(row.provider_code) !== undefined,
    };
  }

  async list(): Promise<{
    items: PublicProviderConfig[];
    known_providers: string[];
  }> {
    const rows = await this.db()('mkt_provider_configs')
      .withSchema(APP)
      .select<ProviderConfigRow[]>('*')
      .orderBy([
        { column: 'channel', order: 'asc' },
        { column: 'provider_code', order: 'asc' },
      ]);

    return {
      items: rows.map((r) => this.toPublic(r)),
      known_providers: this.registry.codes(),
    };
  }

  async get(id: string): Promise<ProviderConfigRow> {
    const row = await this.db()('mkt_provider_configs')
      .withSchema(APP)
      .where({ id })
      .select<ProviderConfigRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'MKT_PROVIDER_NOT_FOUND',
        message: 'Provider configuration was not found.',
      });
    }

    return row;
  }

  /* the active provider row of a channel, null when none is active */
  async activeFor(channel: MessageChannel): Promise<ProviderConfigRow | null> {
    const row = await this.db()('mkt_provider_configs')
      .withSchema(APP)
      .where({ channel, is_active: true })
      .select<ProviderConfigRow[]>('*')
      .first();

    return row ?? null;
  }

  credentialsOf(row: ProviderConfigRow): string | null {
    if (!row.credentials_enc) return null;

    return decryptSecret(row.credentials_enc);
  }

  private assertSecretsAllowed(credentials?: string, webhookSecret?: string) {
    if (credentials !== undefined && !canEncryptSecrets()) {
      throw new UnprocessableEntityException({
        code: 'MKT_SECRET_KEY_MISSING',
        message:
          'MKT_SECRET_KEY (16+ characters) must be set before credentials can be stored.',
      });
    }

    if (webhookSecret !== undefined && webhookSecret.length < 16) {
      throw new UnprocessableEntityException({
        code: 'MKT_WEBHOOK_SECRET_WEAK',
        message: 'The webhook secret must be at least 16 characters.',
      });
    }
  }

  async create(
    dto: CreateProviderConfigDto,
    user: AuthenticatedUserContext,
  ): Promise<PublicProviderConfig> {
    this.assertSecretsAllowed(dto.credentials, dto.webhook_secret);

    const exists = await this.db()('mkt_provider_configs')
      .withSchema(APP)
      .where({ channel: dto.channel, provider_code: dto.provider_code })
      .select<{ id: string }[]>('id')
      .first();

    if (exists) {
      throw new ConflictException({
        code: 'MKT_PROVIDER_EXISTS',
        message: 'This provider is already configured for the channel.',
      });
    }

    const [row] = await this.db()('mkt_provider_configs')
      .withSchema(APP)
      .insert({
        channel: dto.channel,
        provider_code: dto.provider_code,
        display_name: dto.display_name,
        sender_id: dto.sender_id ?? null,
        credentials_enc: dto.credentials
          ? encryptSecret(dto.credentials)
          : null,
        webhook_secret_hash: dto.webhook_secret
          ? sha256Hex(dto.webhook_secret)
          : null,
        config: JSON.stringify(dto.config ?? {}),
        credit_balance: dto.credit_balance ?? null,
        updated_by: user.claims.sub,
      })
      .returning<ProviderConfigRow[]>('*');

    return this.toPublic(row);
  }

  async update(
    id: string,
    dto: UpdateProviderConfigDto,
    user: AuthenticatedUserContext,
  ): Promise<PublicProviderConfig> {
    await this.get(id);
    this.assertSecretsAllowed(dto.credentials, dto.webhook_secret);

    const patch: Record<string, unknown> = {
      updated_at: this.db().fn.now(),
      updated_by: user.claims.sub,
    };

    if (dto.display_name !== undefined) patch.display_name = dto.display_name;
    if (dto.sender_id !== undefined) patch.sender_id = dto.sender_id;
    if (dto.credentials !== undefined)
      patch.credentials_enc = encryptSecret(dto.credentials);
    if (dto.webhook_secret !== undefined) {
      patch.webhook_secret_hash = sha256Hex(dto.webhook_secret);
    }
    if (dto.config !== undefined) patch.config = JSON.stringify(dto.config);
    if (dto.credit_balance !== undefined)
      patch.credit_balance = dto.credit_balance;

    await this.db()('mkt_provider_configs')
      .withSchema(APP)
      .where({ id })
      .update(patch);

    return this.toPublic(await this.get(id));
  }

  /* make this row the single active provider of its channel */
  async activate(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<PublicProviderConfig> {
    const row = await this.get(id);

    if (!this.registry.get(row.provider_code)) {
      throw new UnprocessableEntityException({
        code: 'MKT_PROVIDER_NOT_IMPLEMENTED',
        message: 'No implementation is registered for this provider code.',
      });
    }

    await this.db().transaction(async (trx) => {
      await trx('mkt_provider_configs')
        .withSchema(APP)
        .where({ channel: row.channel, is_active: true })
        .update({ is_active: false, updated_at: trx.fn.now() });
      await trx('mkt_provider_configs').withSchema(APP).where({ id }).update({
        is_active: true,
        updated_at: trx.fn.now(),
        updated_by: user.claims.sub,
      });
    });

    return this.toPublic(await this.get(id));
  }

  async topupCredit(id: string, amount: string): Promise<PublicProviderConfig> {
    const row = await this.get(id);
    const next = new Decimal(row.credit_balance ?? '0').plus(amount);

    await this.db()('mkt_provider_configs')
      .withSchema(APP)
      .where({ id })
      .update({
        credit_balance: next.toFixed(4),
        updated_at: this.db().fn.now(),
      });

    return this.toPublic(await this.get(id));
  }

  /* webhook auth: the provider sends its shared secret in x-webhook-secret */
  async findByWebhookSecret(
    channel: MessageChannel,
    providerCode: string,
    secret: string | undefined,
  ): Promise<ProviderConfigRow | null> {
    if (!secret) return null;

    const row = await this.db()('mkt_provider_configs')
      .withSchema(APP)
      .where({
        channel,
        provider_code: providerCode,
        webhook_secret_hash: sha256Hex(secret),
      })
      .select<ProviderConfigRow[]>('*')
      .first();

    return row ?? null;
  }
}
