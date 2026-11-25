import {
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { MailService } from '../../../mail/mail.service';
import type {
  NtfChannelCode,
  TestChannelDto,
  UpdateChannelDto,
} from '../dto/ntf-channels.dto';
import { NTF_CHANNELS } from '../dto/ntf-channels.dto';

import { ApnsPushProvider } from './apns-push.provider';
import { FcmPushProvider } from './fcm-push.provider';
import {
  canEncryptNtfSecrets,
  decryptNtfSecret,
  encryptNtfSecret,
} from './ntf-crypto';
import { errorText, isRecord, parseJson } from './push.types';
import type {
  ApnsCredentials,
  FcmCredentials,
  PushSendResult,
} from './push.types';

const APP = 'app';
const READINESS_TTL_MS = 30000;

interface ChannelRow {
  channel: NtfChannelCode;
  is_enabled: boolean;
  config: Record<string, unknown>;
  secret_encrypted: string | null;
  secret_last4: string | null;
  last_test_at: Date | null;
  last_test_ok: boolean | null;
  last_test_error: string | null;
  updated_by: string | null;
  updated_at: Date;
}

export interface ChannelView {
  channel: NtfChannelCode;
  is_enabled: boolean;
  /* everything needed is stored */
  configured: boolean;
  /* enabled and configured: this channel really sends */
  ready: boolean;
  config: Record<string, unknown>;
  secret_set: boolean;
  secret_masked: string | null;
  missing: string[];
  last_test_at: Date | null;
  last_test_ok: boolean | null;
  last_test_error: string | null;
  updated_at: Date;
}

export interface Readiness {
  email: boolean;
  fcm: boolean;
  apns: boolean;
  /* any push provider */
  push: boolean;
}

export interface ChannelTestResult {
  channel: NtfChannelCode;
  ok: boolean;
  mode: string;
  detail: string | null;
  error: string | null;
}

const APNS_ID = /^[A-Z0-9]{10}$/;

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/*
 * Z2_FIN - settings of the notification delivery channels: e-mail (SMTP is in
 * the server environment, here only the on/off switch) and the two push
 * providers. Secrets are encrypted (NTF_SECRET_KEY) and never returned.
 * Every real adapter is disabled until it is configured AND enabled.
 */
@Injectable()
export class NtfChannelsService {
  private cache: { at: number; value: Readiness } | null = null;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly mail: MailService,
    private readonly fcm: FcmPushProvider,
    private readonly apns: ApnsPushProvider,
  ) {}

  /* ------------------------------ reads ----------------------------- */

  async list(): Promise<ChannelView[]> {
    const rows = await this.rows();

    return NTF_CHANNELS.map((channel) => this.view(this.rowOf(rows, channel)));
  }

  async get(channel: string): Promise<ChannelView> {
    this.assertChannel(channel);

    return this.view(this.rowOf(await this.rows(), channel));
  }

  /* cached for 30 seconds (the producer asks on every notification) */
  async readiness(): Promise<Readiness> {
    if (this.cache && Date.now() - this.cache.at < READINESS_TTL_MS)
      return this.cache.value;

    const rows = await this.rows();
    const email = this.view(this.rowOf(rows, 'email')).ready;
    const fcm = this.view(this.rowOf(rows, 'fcm')).ready;
    const apns = this.view(this.rowOf(rows, 'apns')).ready;
    const value: Readiness = { email, fcm, apns, push: fcm || apns };

    this.cache = { at: Date.now(), value };

    return value;
  }

  async fcmCredentials(): Promise<FcmCredentials | null> {
    const row = this.rowOf(await this.rows(), 'fcm');

    if (!this.view(row).ready || !row.secret_encrypted) return null;

    try {
      const parsed = parseJson(decryptNtfSecret(row.secret_encrypted));

      if (!isRecord(parsed)) return null;

      const projectId =
        asText(row.config.project_id) || asText(parsed.project_id);

      return {
        project_id: projectId,
        client_email: asText(parsed.client_email),
        private_key: asText(parsed.private_key),
        token_uri: asText(parsed.token_uri) || undefined,
      };
    } catch {
      return null;
    }
  }

  async apnsCredentials(): Promise<ApnsCredentials | null> {
    const row = this.rowOf(await this.rows(), 'apns');

    if (!this.view(row).ready || !row.secret_encrypted) return null;

    try {
      return {
        team_id: asText(row.config.team_id),
        key_id: asText(row.config.key_id),
        bundle_id: asText(row.config.bundle_id),
        environment:
          asText(row.config.environment) === 'sandbox'
            ? 'sandbox'
            : 'production',
        private_key: decryptNtfSecret(row.secret_encrypted),
      };
    } catch {
      return null;
    }
  }

  /* ----------------------------- update ----------------------------- */

  async update(
    channel: string,
    dto: UpdateChannelDto,
    userId: string,
  ): Promise<ChannelView> {
    this.assertChannel(channel);

    const db = this.databaseService.getConnection();
    const current = this.rowOf(await this.rows(), channel);
    const patch: Record<string, unknown> = {
      updated_by: userId,
      updated_at: new Date(),
    };
    let config = current.config;

    if (dto.config !== undefined) {
      config = this.validConfig(channel, dto.config);
      patch.config = JSON.stringify(config);
    }

    if (dto.secret !== undefined) {
      if (channel === 'email') {
        throw new UnprocessableEntityException({
          code: 'NTF_CHANNEL_NO_SECRET',
          message:
            'The e-mail channel uses the SMTP settings of the server; there is no secret to store.',
        });
      }

      if (!canEncryptNtfSecrets()) {
        throw new ServiceUnavailableException({
          code: 'NTF_SECRET_KEY_MISSING',
          message:
            'NTF_SECRET_KEY (16+ characters) is not set in the server configuration (.env).',
        });
      }

      const checked = this.validSecret(channel, dto.secret);

      patch.secret_encrypted = encryptNtfSecret(dto.secret.trim());
      patch.secret_last4 = checked.last4;

      if (
        channel === 'fcm' &&
        !asText(config.project_id) &&
        checked.projectId
      ) {
        config = { ...config, project_id: checked.projectId };
        patch.config = JSON.stringify(config);
      }
    }

    if (dto.is_enabled !== undefined) {
      patch.is_enabled = dto.is_enabled;
    }

    const next: ChannelRow = {
      ...current,
      config,
      is_enabled: dto.is_enabled ?? current.is_enabled,
      secret_encrypted:
        typeof patch.secret_encrypted === 'string'
          ? patch.secret_encrypted
          : current.secret_encrypted,
    };
    const missing = this.missing(next);

    if (next.is_enabled && !current.is_enabled && missing.length > 0) {
      throw new UnprocessableEntityException({
        code: 'NTF_CHANNEL_INCOMPLETE',
        message: 'The channel cannot be enabled before it is fully configured.',
        missing,
      });
    }

    await db('ntf_channel_settings')
      .withSchema(APP)
      .where({ channel })
      .update(patch);
    this.cache = null;

    return this.get(channel);
  }

  /* ------------------------------ test ------------------------------ */

  async test(
    channel: string,
    dto: TestChannelDto,
    userId: string,
  ): Promise<ChannelTestResult> {
    this.assertChannel(channel);

    const result = await this.runTest(channel, dto, userId);

    await this.databaseService
      .getConnection()('ntf_channel_settings')
      .withSchema(APP)
      .where({ channel })
      .update({
        last_test_at: new Date(),
        last_test_ok: result.ok,
        last_test_error: result.error ? result.error.slice(0, 500) : null,
      });

    return result;
  }

  private async runTest(
    channel: NtfChannelCode,
    dto: TestChannelDto,
    userId: string,
  ): Promise<ChannelTestResult> {
    const row = this.rowOf(await this.rows(), channel);
    const missing = this.missing(row);

    if (missing.length > 0) {
      return {
        channel,
        ok: false,
        mode: 'not_configured',
        detail: null,
        error: `Missing: ${missing.join(', ')}`,
      };
    }

    if (channel === 'email') {
      const to = dto.to ?? (await this.emailOf(userId));

      if (!to) {
        return {
          channel,
          ok: false,
          mode: 'email',
          detail: null,
          error: 'Send "to": the account has no e-mail address.',
        };
      }

      try {
        await this.mail.sendNotice(to, {
          subject: 'Notification channel test',
          title: 'Notification e-mail test',
          intro:
            'This message confirms that notification e-mails leave the server.',
          note: 'Sent from the notification channel settings.',
          text: 'Notification e-mail test.',
        });

        return {
          channel,
          ok: true,
          mode: 'email',
          detail: `sent to ${to}`,
          error: null,
        };
      } catch (error) {
        return {
          channel,
          ok: false,
          mode: 'email',
          detail: null,
          error: this.failureText(error),
        };
      }
    }

    if (channel === 'fcm') {
      const fcmCredentials = await this.fcmCredentials();

      if (!fcmCredentials) {
        return {
          channel,
          ok: false,
          mode: 'not_configured',
          detail: null,
          error:
            'The stored credentials cannot be read (check NTF_SECRET_KEY).',
        };
      }

      if (!dto.token) {
        const probe = await this.fcm.send(
          fcmCredentials,
          { platform: 'android', token: 'credential-check', provider: 'fcm' },
          { title: 'test', body: 'test', data: {} },
          { validateOnly: true },
        );

        /* a rejected fake token still proves the OAuth exchange worked */
        const authOk = probe.ok || probe.invalid_token;

        return {
          channel,
          ok: authOk,
          mode: 'credentials_only',
          detail: authOk ? 'The service account was accepted by Google.' : null,
          error: authOk ? null : probe.error,
        };
      }

      const dry = dto.dry_run !== false;
      const sent = await this.fcm.send(
        fcmCredentials,
        {
          platform: dto.platform ?? 'android',
          token: dto.token,
          provider: 'fcm',
        },
        {
          title: 'Test',
          body: 'Notification channel test',
          data: { kind: 'channel_test' },
        },
        { validateOnly: dry },
      );

      return this.fromPush(
        channel,
        dry ? 'fcm_validate_only' : 'fcm_delivery',
        sent,
      );
    }

    const apnsCredentials = await this.apnsCredentials();

    if (!apnsCredentials) {
      return {
        channel,
        ok: false,
        mode: 'not_configured',
        detail: null,
        error: 'The stored credentials cannot be read (check NTF_SECRET_KEY).',
      };
    }

    if (!dto.token) {
      return {
        channel,
        ok: true,
        mode: 'credentials_only',
        detail:
          'APNs has no dry-run: send a device token to test a real delivery.',
        error: null,
      };
    }

    const sent = await this.apns.send(
      apnsCredentials,
      { platform: 'ios', token: dto.token, provider: 'apns' },
      {
        title: 'Test',
        body: 'Notification channel test',
        data: { kind: 'channel_test' },
      },
    );

    return this.fromPush(channel, 'apns_delivery', sent);
  }

  /* ----------------------------- helpers ---------------------------- */

  private fromPush(
    channel: NtfChannelCode,
    mode: string,
    sent: PushSendResult,
  ): ChannelTestResult {
    return {
      channel,
      ok: sent.ok,
      mode,
      detail: sent.ok ? (sent.provider_ref ?? 'accepted') : null,
      error: sent.ok
        ? null
        : sent.invalid_token
          ? `The token is invalid: ${sent.error ?? ''}`
          : sent.error,
    };
  }

  private failureText(error: unknown): string {
    if (typeof error === 'object' && error !== null) {
      const getResponse = (error as { getResponse?: () => unknown })
        .getResponse;

      if (typeof getResponse === 'function') {
        const response = getResponse.call(error);

        if (isRecord(response) && typeof response.code === 'string') {
          return `${response.code}: ${asText(response.message)}`.slice(0, 300);
        }
      }
    }

    return errorText(error);
  }

  private async emailOf(userId: string): Promise<string | null> {
    const row = await this.databaseService
      .getConnection()('sec_users')
      .withSchema(APP)
      .where({ id: userId })
      .select<{ email: string | null }[]>('email')
      .first();

    return row?.email ?? null;
  }

  private assertChannel(channel: string): asserts channel is NtfChannelCode {
    if (!(NTF_CHANNELS as readonly string[]).includes(channel)) {
      throw new NotFoundException({
        code: 'NTF_CHANNEL_NOT_FOUND',
        message: 'Unknown channel (email, fcm or apns).',
      });
    }
  }

  private async rows(): Promise<ChannelRow[]> {
    return this.databaseService
      .getConnection()('ntf_channel_settings')
      .withSchema(APP)
      .select<ChannelRow[]>('*');
  }

  private rowOf(rows: ChannelRow[], channel: NtfChannelCode): ChannelRow {
    return (
      rows.find((row) => row.channel === channel) ?? {
        channel,
        is_enabled: false,
        config: {},
        secret_encrypted: null,
        secret_last4: null,
        last_test_at: null,
        last_test_ok: null,
        last_test_error: null,
        updated_by: null,
        updated_at: new Date(0),
      }
    );
  }

  private missing(row: ChannelRow): string[] {
    const list: string[] = [];

    if (row.channel === 'email') {
      if (!this.mail.isConfigured())
        list.push(
          'SMTP_HOST / SMTP_USER / SMTP_PASSWORD / MAIL_FROM (server environment)',
        );

      return list;
    }

    if (!row.secret_encrypted) list.push('secret');

    if (!canEncryptNtfSecrets())
      list.push('NTF_SECRET_KEY (server environment)');

    if (row.channel === 'fcm') {
      if (!asText(row.config.project_id)) list.push('config.project_id');

      return list;
    }

    for (const key of ['team_id', 'key_id', 'bundle_id']) {
      if (!asText(row.config[key])) list.push(`config.${key}`);
    }

    return list;
  }

  private view(row: ChannelRow): ChannelView {
    const missing = this.missing(row);
    const configured = missing.length === 0;

    return {
      channel: row.channel,
      is_enabled: row.is_enabled,
      configured,
      ready: row.is_enabled && configured,
      config: row.config,
      secret_set: row.secret_encrypted !== null,
      secret_masked: row.secret_last4 ? `••••${row.secret_last4}` : null,
      missing,
      last_test_at: row.last_test_at,
      last_test_ok: row.last_test_ok,
      last_test_error: row.last_test_error,
      updated_at: row.updated_at,
    };
  }

  private validConfig(
    channel: NtfChannelCode,
    input: Record<string, unknown>,
  ): Record<string, unknown> {
    const bad = (message: string): UnprocessableEntityException =>
      new UnprocessableEntityException({ code: 'NTF_CONFIG_INVALID', message });

    if (channel === 'email') {
      if (Object.keys(input).length > 0)
        throw bad('The e-mail channel has no settings here.');

      return {};
    }

    if (channel === 'fcm') {
      const allowed = Object.keys(input).filter((key) => key !== 'project_id');

      if (allowed.length > 0)
        throw bad(`Unknown fcm setting: ${allowed.join(', ')}`);

      const projectId = asText(input.project_id);

      if (
        input.project_id !== undefined &&
        !/^[a-z][a-z0-9-]{4,60}$/.test(projectId)
      ) {
        throw bad('project_id is not a valid Firebase project id.');
      }

      return projectId ? { project_id: projectId } : {};
    }

    const unknown = Object.keys(input).filter(
      (key) => !['team_id', 'key_id', 'bundle_id', 'environment'].includes(key),
    );

    if (unknown.length > 0)
      throw bad(`Unknown apns setting: ${unknown.join(', ')}`);

    const teamId = asText(input.team_id);
    const keyId = asText(input.key_id);
    const bundleId = asText(input.bundle_id);
    const environment = asText(input.environment) || 'production';

    if (teamId && !APNS_ID.test(teamId))
      throw bad('team_id must be 10 letters / digits.');

    if (keyId && !APNS_ID.test(keyId))
      throw bad('key_id must be 10 letters / digits.');

    if (bundleId && !/^[A-Za-z0-9.-]{3,150}$/.test(bundleId))
      throw bad('bundle_id is not valid.');

    if (!['production', 'sandbox'].includes(environment))
      throw bad('environment must be production or sandbox.');

    return { team_id: teamId, key_id: keyId, bundle_id: bundleId, environment };
  }

  private validSecret(
    channel: 'fcm' | 'apns',
    secret: string,
  ): { last4: string; projectId: string } {
    const bad = (message: string): UnprocessableEntityException =>
      new UnprocessableEntityException({ code: 'NTF_SECRET_INVALID', message });
    const text = secret.trim();

    if (channel === 'fcm') {
      const parsed = parseJson(text);

      if (
        !isRecord(parsed) ||
        !asText(parsed.client_email) ||
        !asText(parsed.private_key).includes('PRIVATE KEY')
      ) {
        throw bad(
          'Send the service account JSON (it must contain client_email and private_key).',
        );
      }

      const keyId = asText(parsed.private_key_id);

      return {
        last4: keyId ? keyId.slice(-4) : '****',
        projectId: asText(parsed.project_id),
      };
    }

    if (
      !text.includes('BEGIN PRIVATE KEY') ||
      !text.includes('END PRIVATE KEY')
    ) {
      throw bad('Send the APNs authentication key (.p8) as PEM text.');
    }

    return {
      last4: text
        .replace(/-----[^-]+-----/g, '')
        .replace(/\s+/g, '')
        .slice(-4),
      projectId: '',
    };
  }
}
