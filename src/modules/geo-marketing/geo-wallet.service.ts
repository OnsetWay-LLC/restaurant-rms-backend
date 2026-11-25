import { randomUUID } from 'crypto';

import {
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { DatabaseService } from '../../database/database.service';
import {
  canEncryptSecrets,
  decryptSecret,
  encryptSecret,
} from '../marketing/common/mkt-util';

import type {
  AppleWalletConfigDto,
  GoogleWalletConfigDto,
} from './dto/geo.dto';
import { GeoConsentService } from './geo-consent.service';
import { GeoDeliveryService } from './geo-delivery.service';
import { GeoOffersService } from './geo-offers.service';
import { passAuthToken } from './geo-pass-util';
import { GeoSettingsService } from './geo-settings.service';
import { fieldError, invalidFields } from './geo-validation';
import type { FieldError } from './geo-validation';
import { GeoWalletAssetsService } from './geo-wallet-assets.service';
import {
  foldLine,
  parseObject,
  signTicket,
  str,
  ticketExp,
  vcardEscape,
  verifyTicket,
} from './geo-util';
import { API_PREFIX, APP } from './geo.constants';
import type {
  ActiveFence,
  GeoSettingsRow,
  OfferRow,
  PassRow,
  SubscriberRow,
  WalletConfigRow,
} from './geo.types';
import { GoogleWalletApi } from './providers/google-wallet-api';
import {
  certPassTypeId,
  normalizePem,
  parseCertificate,
  parsePrivateKey,
} from './providers/pem-tools';
import type { CertInfo } from './providers/pem-tools';
import {
  MockApplePassProvider,
  MockGooglePassProvider,
  OpensslApplePassProvider,
  SignedGooglePassProvider,
  googleObjectId,
} from './providers/wallet-providers';
import type {
  AppleConfig,
  ApplePassProvider,
  GoogleConfig,
  GooglePassProvider,
  PassInput,
} from './providers/wallet-providers';

const DOWNLOAD_TTL_SECONDS = 15 * 60;
const DAY_MS = 86_400_000;

export interface WalletLinks {
  vcard_url: string;
  apple_pass_url: string | null;
  google_wallet_url: string | null;
  apple_mode: 'real' | 'mock' | null;
  google_mode: 'real' | 'mock' | null;
  expires_in_seconds: number;
}

export interface ApplePreview {
  kind: 'apple';
  mode: 'real' | 'mock';
  signed: boolean;
  buffer: Buffer;
  filename: string;
}

export interface GooglePreview {
  kind: 'google';
  mode: 'real' | 'mock';
  save_url: string;
}

export interface SecretState {
  set: boolean;
  /* never the secret: a short fingerprint of a certificate, or null */
  hint: string | null;
}

export interface CertSummary {
  subject_cn: string | null;
  issuer_cn: string | null;
  pass_type_id: string | null;
  team_id: string | null;
  not_after: string;
  days_left: number;
  expired: boolean;
  fingerprint: string;
}

export interface WalletStatus {
  kind: 'apple' | 'google';
  is_enabled: boolean;
  configured: boolean;
  mode: 'real' | 'mock' | 'off';
  settings: Record<string, unknown>;
  has_credentials: boolean;
  /* which secret fields are stored (values are never returned) */
  secrets: Record<string, SecretState>;
  /* Apple only: what the stored certificates say */
  certificate: CertSummary | null;
  wwdr: CertSummary | null;
}

/* what the pass builders need to know about a stored pass */
export interface GoogleSetup {
  config: GoogleConfig;
  origins: string[];
  api: GoogleWalletApi;
}

function summarize(info: CertInfo | null): CertSummary | null {
  if (!info) return null;

  return {
    subject_cn: info.subject.CN ?? null,
    issuer_cn: info.issuer.CN ?? null,
    pass_type_id: certPassTypeId(info),
    team_id: info.subject.OU ?? null,
    not_after: info.not_after.toISOString(),
    days_left: info.days_left,
    expired: info.days_left < 0,
    fingerprint: info.fingerprint,
  };
}

/*
 * Contact card (vCard) and wallet passes. The pass carries the branch
 * coordinates and a relevance radius, so the PHONE decides when to show it
 * (lock screen near the restaurant). Apple needs a Pass Type ID certificate
 * and Google Wallet needs an issuer account with a service account; until
 * they are configured nothing real is issued (see wallet_mock_enabled).
 */
@Injectable()
export class GeoWalletService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: GeoSettingsService,
    private readonly offers: GeoOffersService,
    private readonly consent: GeoConsentService,
    private readonly delivery: GeoDeliveryService,
    private readonly assets: GeoWalletAssetsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* -------------------------------- vCard -------------------------------- */

  async vcard(fence: ActiveFence): Promise<string> {
    const profile = await this.settings.profile();
    const org = (await this.settings.get()).pass_org_name ?? profile.name;
    const phone = fence.phone ?? profile.phone;
    const lines = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'PRODID:-//RMS Geo Marketing//EN',
      `FN:${vcardEscape(`${org} - ${fence.name}`)}`,
      `N:${vcardEscape(fence.name)};${vcardEscape(org)};;;`,
      `ORG:${vcardEscape(org)}`,
      'X-ABShowAs:COMPANY',
    ];

    if (phone) lines.push(`TEL;TYPE=WORK,VOICE:${vcardEscape(phone)}`);
    if (profile.email)
      lines.push(`EMAIL;TYPE=WORK:${vcardEscape(profile.email)}`);
    if (fence.website) lines.push(`URL:${fence.website}`);
    if (fence.address)
      lines.push(`ADR;TYPE=WORK:;;${vcardEscape(fence.address)};;;;`);

    lines.push(
      `GEO:${fence.latitude.toFixed(6)};${fence.longitude.toFixed(6)}`,
      'END:VCARD',
    );

    return `${lines.map(foldLine).join('\r\n')}\r\n`;
  }

  /* --------------------------- provider selection --------------------------- */

  async configRow(kind: 'apple' | 'google'): Promise<WalletConfigRow> {
    const row = await this.db()('mkt_geo_wallet_config')
      .withSchema(APP)
      .where({ kind })
      .select<WalletConfigRow[]>('*')
      .first();

    if (!row) throw new Error(`mkt_geo_wallet_config row ${kind} is missing`);

    return row;
  }

  secretsOf(row: WalletConfigRow): Record<string, unknown> {
    if (!row.credentials_enc) return {};

    try {
      return parseObject(decryptSecret(row.credentials_enc)) ?? {};
    } catch {
      return {};
    }
  }

  appleConfigOf(row: WalletConfigRow): AppleConfig | null {
    const secrets = this.secretsOf(row);
    const passTypeId = str(row.settings.pass_type_id);
    const teamId = str(row.settings.team_id);
    const cert = str(secrets.certificate_pem);
    const key = str(secrets.private_key_pem);
    const wwdr = str(secrets.wwdr_pem);

    if (!passTypeId || !teamId || !cert || !key || !wwdr) return null;

    return {
      pass_type_id: passTypeId,
      team_id: teamId,
      certificate_pem: cert,
      private_key_pem: key,
      key_passphrase: str(secrets.key_passphrase),
      wwdr_pem: wwdr,
    };
  }

  googleConfigOf(row: WalletConfigRow): GoogleConfig | null {
    const secrets = this.secretsOf(row);
    const issuer = str(row.settings.issuer_id);
    const email = str(row.settings.service_account_email);
    const key = str(secrets.private_key_pem);

    if (!issuer || !email || !key) return null;

    return {
      issuer_id: issuer,
      service_account_email: email,
      private_key_pem: key,
    };
  }

  async appleProvider(allowMock: boolean): Promise<ApplePassProvider | null> {
    const row = await this.configRow('apple');
    const cfg = row.is_enabled ? this.appleConfigOf(row) : null;

    if (cfg) return new OpensslApplePassProvider(cfg);

    return allowMock ? new MockApplePassProvider() : null;
  }

  async googleProvider(allowMock: boolean): Promise<GooglePassProvider | null> {
    const row = await this.configRow('google');
    const cfg = row.is_enabled ? this.googleConfigOf(row) : null;

    if (cfg) {
      const origins = Array.isArray(row.settings.origins)
        ? (row.settings.origins as unknown[]).filter(
            (o): o is string => typeof o === 'string',
          )
        : [];

      return new SignedGooglePassProvider(cfg, origins);
    }

    return allowMock ? new MockGooglePassProvider() : null;
  }

  /* the real Google setup (enabled + complete) with an API client, or null */
  async googleSetup(): Promise<GoogleSetup | null> {
    const row = await this.configRow('google');
    const config = row.is_enabled ? this.googleConfigOf(row) : null;

    if (!config) return null;

    const origins = Array.isArray(row.settings.origins)
      ? (row.settings.origins as unknown[]).filter(
          (o): o is string => typeof o === 'string',
        )
      : [];

    return { config, origins, api: new GoogleWalletApi(config) };
  }

  /* the provider that can rebuild an already issued Apple pass (same mode and pass type id) */
  async appleProviderForPass(pass: PassRow): Promise<ApplePassProvider | null> {
    if (pass.mode === 'real') {
      const row = await this.configRow('apple');
      const cfg = row.is_enabled ? this.appleConfigOf(row) : null;

      return cfg && cfg.pass_type_id === pass.pass_type_id
        ? new OpensslApplePassProvider(cfg)
        : null;
    }

    return (await this.settings.get()).wallet_mock_enabled
      ? new MockApplePassProvider()
      : null;
  }

  /* ---------------------------- admin configuration ---------------------------- */

  async status(): Promise<WalletStatus[]> {
    const settings = await this.settings.get();
    const out: WalletStatus[] = [];

    for (const kind of ['apple', 'google'] as const) {
      const row = await this.configRow(kind);
      const secrets = this.secretsOf(row);
      const complete =
        kind === 'apple'
          ? this.appleConfigOf(row) !== null
          : this.googleConfigOf(row) !== null;
      const real = row.is_enabled && complete;
      const certPem = str(secrets.certificate_pem);
      const wwdrPem = str(secrets.wwdr_pem);
      const cert =
        kind === 'apple' && certPem ? parseCertificate(certPem) : null;
      const wwdr =
        kind === 'apple' && wwdrPem ? parseCertificate(wwdrPem) : null;
      const state = (
        value: unknown,
        hint: string | null = null,
      ): SecretState => ({ set: str(value) !== null, hint });
      const secretStates: Record<string, SecretState> =
        kind === 'apple'
          ? {
              certificate_pem: state(
                secrets.certificate_pem,
                cert ? cert.fingerprint : null,
              ),
              private_key_pem: state(secrets.private_key_pem),
              key_passphrase: state(secrets.key_passphrase),
              wwdr_pem: state(secrets.wwdr_pem, wwdr ? wwdr.fingerprint : null),
            }
          : { private_key_pem: state(secrets.private_key_pem) };

      out.push({
        kind,
        is_enabled: row.is_enabled,
        configured: complete,
        mode: real ? 'real' : settings.wallet_mock_enabled ? 'mock' : 'off',
        settings: row.settings,
        has_credentials: row.credentials_enc !== null,
        secrets: secretStates,
        certificate: summarize(cert),
        wwdr: summarize(wwdr),
      });
    }

    return out;
  }

  private mergeSecrets(
    row: WalletConfigRow,
    incoming: Record<string, string | undefined>,
  ): string | null {
    const next: Record<string, unknown> = { ...this.secretsOf(row) };
    let touched = false;

    for (const [key, value] of Object.entries(incoming)) {
      if (value !== undefined) {
        next[key] = value;
        touched = true;
      }
    }

    if (!touched) return row.credentials_enc;

    if (!canEncryptSecrets()) {
      throw new UnprocessableEntityException({
        code: 'MKT_SECRET_KEY_MISSING',
        message:
          'MKT_SECRET_KEY (16+ characters) must be set before wallet credentials can be stored.',
      });
    }

    return encryptSecret(JSON.stringify(next));
  }

  async updateApple(
    dto: AppleWalletConfigDto,
    user: AuthenticatedUserContext,
  ): Promise<WalletStatus[]> {
    const row = await this.configRow('apple');
    const settings: Record<string, unknown> = { ...row.settings };
    const errors: FieldError[] = [];

    if (dto.pass_type_id !== undefined) {
      if (!/^pass\.[A-Za-z0-9.-]{2,90}$/.test(dto.pass_type_id)) {
        errors.push(
          fieldError(
            'pass_type_id',
            'GEO_APPLE_PASS_TYPE_FORMAT',
            'pass_type_id must look like pass.com.yourcompany.offers.',
            'معرّف نوع البطاقة يجب أن يكون بالشكل pass.com.yourcompany.offers.',
          ),
        );
      }

      settings.pass_type_id = dto.pass_type_id;
    }

    if (dto.team_id !== undefined) {
      if (!/^[A-Z0-9]{10}$/.test(dto.team_id)) {
        errors.push(
          fieldError(
            'team_id',
            'GEO_APPLE_TEAM_ID_FORMAT',
            'team_id is the 10 character Apple Team ID (capital letters and digits).',
            'معرّف الفريق Team ID من 10 خانات (أحرف كبيرة وأرقام).',
          ),
        );
      }

      settings.team_id = dto.team_id;
    }

    const incoming: Record<string, string | undefined> = {
      certificate_pem:
        dto.certificate_pem === undefined
          ? undefined
          : normalizePem(dto.certificate_pem),
      private_key_pem:
        dto.private_key_pem === undefined
          ? undefined
          : normalizePem(dto.private_key_pem),
      key_passphrase: dto.key_passphrase,
      wwdr_pem:
        dto.wwdr_pem === undefined ? undefined : normalizePem(dto.wwdr_pem),
    };

    if (
      incoming.certificate_pem !== undefined &&
      !parseCertificate(incoming.certificate_pem)
    ) {
      errors.push(
        fieldError(
          'certificate_pem',
          'GEO_PEM_INVALID',
          'certificate_pem is not a readable PEM certificate (-----BEGIN CERTIFICATE-----).',
          'شهادة Apple غير صالحة: يجب أن تكون بصيغة PEM تبدأ بـ BEGIN CERTIFICATE.',
        ),
      );
    }

    if (
      incoming.wwdr_pem !== undefined &&
      !parseCertificate(incoming.wwdr_pem)
    ) {
      errors.push(
        fieldError(
          'wwdr_pem',
          'GEO_PEM_INVALID',
          'wwdr_pem is not a readable PEM certificate.',
          'شهادة WWDR غير صالحة: يجب أن تكون بصيغة PEM.',
        ),
      );
    }

    if (errors.length > 0)
      throw invalidFields('GEO_WALLET_CONFIG_INVALID', errors);

    const enc = this.mergeSecrets(row, incoming);
    const candidate: WalletConfigRow = {
      ...row,
      settings,
      credentials_enc: enc,
    };
    const secrets = this.secretsOf(candidate);
    const certPem = str(secrets.certificate_pem);
    const keyPem = str(secrets.private_key_pem);
    const cert = certPem ? parseCertificate(certPem) : null;
    const willBeEnabled = dto.is_enabled ?? row.is_enabled;

    if (
      keyPem &&
      (incoming.private_key_pem !== undefined ||
        incoming.key_passphrase !== undefined)
    ) {
      const parsed = parsePrivateKey(keyPem, str(secrets.key_passphrase));

      if (!parsed.ok) {
        errors.push(
          parsed.reason === 'passphrase'
            ? fieldError(
                'key_passphrase',
                'GEO_KEY_PASSPHRASE',
                'The private key is encrypted: send the correct key_passphrase.',
                'المفتاح الخاص مشفّر: أدخل كلمة المرور الصحيحة.',
              )
            : fieldError(
                'private_key_pem',
                'GEO_PEM_INVALID',
                'private_key_pem is not a readable PEM private key.',
                'المفتاح الخاص غير صالح: يجب أن يكون بصيغة PEM.',
              ),
        );
      } else if (cert && !cert.cert.checkPrivateKey(parsed.key)) {
        errors.push(
          fieldError(
            'private_key_pem',
            'GEO_KEY_CERT_MISMATCH',
            'The private key does not belong to this certificate.',
            'المفتاح الخاص لا يطابق الشهادة.',
          ),
        );
      }
    }

    if (willBeEnabled && cert) {
      const typeId = certPassTypeId(cert);
      const configured = str(settings.pass_type_id);
      const team = str(settings.team_id);

      if (cert.days_left < 0) {
        errors.push(
          fieldError(
            'certificate_pem',
            'GEO_CERT_EXPIRED',
            'The pass certificate has expired. Create a new one in the Apple Developer account.',
            'انتهت صلاحية شهادة Apple. أنشئ شهادة جديدة من حساب المطور.',
          ),
        );
      }

      if (typeId && configured && typeId !== configured) {
        errors.push(
          fieldError(
            'pass_type_id',
            'GEO_PASS_TYPE_MISMATCH',
            `The certificate was issued for ${typeId}, not ${configured}.`,
            `الشهادة صادرة لمعرّف ${typeId} وليس ${configured}.`,
          ),
        );
      }

      if (cert.subject.OU && team && cert.subject.OU !== team) {
        errors.push(
          fieldError(
            'team_id',
            'GEO_TEAM_ID_MISMATCH',
            `The certificate belongs to team ${cert.subject.OU}, not ${team}.`,
            `الشهادة تخص الفريق ${cert.subject.OU} وليس ${team}.`,
          ),
        );
      }
    }

    if (errors.length > 0)
      throw invalidFields('GEO_WALLET_CONFIG_INVALID', errors);

    if (dto.is_enabled === true && this.appleConfigOf(candidate) === null) {
      throw new UnprocessableEntityException({
        code: 'GEO_WALLET_CONFIG_INCOMPLETE',
        message:
          'pass_type_id, team_id, certificate_pem, private_key_pem and wwdr_pem are all required.',
      });
    }

    await this.db()('mkt_geo_wallet_config')
      .withSchema(APP)
      .where({ kind: 'apple' })
      .update({
        settings: JSON.stringify(settings),
        credentials_enc: enc,
        is_enabled: dto.is_enabled ?? row.is_enabled,
        updated_at: this.db().fn.now(),
        updated_by: user.claims.sub,
      });

    return this.status();
  }

  async updateGoogle(
    dto: GoogleWalletConfigDto,
    user: AuthenticatedUserContext,
  ): Promise<WalletStatus[]> {
    const row = await this.configRow('google');
    const settings: Record<string, unknown> = { ...row.settings };
    const errors: FieldError[] = [];

    if (dto.issuer_id !== undefined) {
      if (!/^[0-9]{10,25}$/.test(dto.issuer_id)) {
        errors.push(
          fieldError(
            'issuer_id',
            'GEO_GOOGLE_ISSUER_FORMAT',
            'issuer_id is the numeric Issuer ID from the Google Pay and Wallet console (digits only).',
            'معرّف الجهة المصدرة Issuer ID أرقام فقط، من لوحة Google Pay & Wallet.',
          ),
        );
      }

      settings.issuer_id = dto.issuer_id;
    }

    if (dto.service_account_email !== undefined) {
      if (
        !/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.gserviceaccount\.com$/.test(
          dto.service_account_email,
        )
      ) {
        errors.push(
          fieldError(
            'service_account_email',
            'GEO_GOOGLE_SA_FORMAT',
            'service_account_email must end with .gserviceaccount.com.',
            'بريد حساب الخدمة يجب أن ينتهي بـ gserviceaccount.com.',
          ),
        );
      }

      settings.service_account_email = dto.service_account_email;
    }

    if (dto.origins !== undefined) settings.origins = dto.origins;

    const keyPem =
      dto.private_key_pem === undefined
        ? undefined
        : normalizePem(dto.private_key_pem);

    if (keyPem !== undefined) {
      const parsed = parsePrivateKey(keyPem, null);

      if (!parsed.ok) {
        errors.push(
          fieldError(
            'private_key_pem',
            'GEO_PEM_INVALID',
            'private_key_pem is not a readable PEM private key (copy the private_key value of the service account JSON).',
            'المفتاح الخاص غير صالح: انسخ قيمة private_key من ملف JSON الخاص بحساب الخدمة.',
          ),
        );
      } else if (parsed.type !== 'rsa') {
        errors.push(
          fieldError(
            'private_key_pem',
            'GEO_GOOGLE_KEY_TYPE',
            'The service account key must be an RSA key.',
            'مفتاح حساب الخدمة يجب أن يكون من نوع RSA.',
          ),
        );
      }
    }

    if (errors.length > 0)
      throw invalidFields('GEO_WALLET_CONFIG_INVALID', errors);

    const enc = this.mergeSecrets(row, { private_key_pem: keyPem });
    const candidate: WalletConfigRow = {
      ...row,
      settings,
      credentials_enc: enc,
    };

    if (dto.is_enabled === true && this.googleConfigOf(candidate) === null) {
      throw new UnprocessableEntityException({
        code: 'GEO_WALLET_CONFIG_INCOMPLETE',
        message:
          'issuer_id, service_account_email and private_key_pem are all required.',
      });
    }

    await this.db()('mkt_geo_wallet_config')
      .withSchema(APP)
      .where({ kind: 'google' })
      .update({
        settings: JSON.stringify(settings),
        credentials_enc: enc,
        is_enabled: dto.is_enabled ?? row.is_enabled,
        updated_at: this.db().fn.now(),
        updated_by: user.claims.sub,
      });

    return this.status();
  }

  /* ------------------------------- the pass data ------------------------------- */

  private async bestOffer(
    fence: ActiveFence,
    offerId: string | null,
  ): Promise<OfferRow | null> {
    if (offerId) return this.offers.get(offerId);

    const tz = await this.settings.timezone();
    const list = await this.offers.eligible(
      fence.branch_id,
      new Date(),
      tz,
      null,
      fence.radius_m,
    );

    return list.find((o) => o.channels.includes('wallet')) ?? null;
  }

  /* https base + /api/v1/public/geo/pkws; iOS refuses a non-https web service */
  private webServiceUrl(settings: GeoSettingsRow): string | null {
    const base = settings.public_base_url
      ? settings.public_base_url.replace(/\/+$/, '')
      : null;

    return base && base.startsWith('https://')
      ? `${base}${API_PREFIX}/public/geo/pkws`
      : null;
  }

  async passInput(
    locale: 'ar' | 'en',
    subscriberId: string | null,
    fence: ActiveFence,
    offer: OfferRow | null,
    settings: GeoSettingsRow,
    extra: {
      serial?: string;
      validTo?: Date;
      voided?: boolean;
      preview?: boolean;
    } = {},
  ): Promise<PassInput> {
    const profile = await this.settings.profile();
    const ar = locale === 'ar';
    const org = settings.pass_org_name ?? profile.name;
    const serial =
      extra.serial ?? `P${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const validTo =
      extra.validTo ??
      new Date(Date.now() + settings.pass_validity_days * DAY_MS);
    const until =
      offer?.valid_to && new Date(offer.valid_to).getTime() < validTo.getTime()
        ? new Date(offer.valid_to)
        : validTo;
    const optout = subscriberId
      ? await this.delivery.optoutUrl(subscriberId)
      : null;
    const terms = [
      ar
        ? `صالح حتى ${until.toISOString().slice(0, 10)}.`
        : `Valid until ${until.toISOString().slice(0, 10)}.`,
      optout
        ? ar
          ? `لإيقاف العروض: ${optout}`
          : `To stop offers: ${optout}`
        : '',
    ]
      .filter((x) => x.length > 0)
      .join(' ');
    const webService =
      extra.preview === true ? null : this.webServiceUrl(settings);
    const urls = await this.assets.urls();

    return {
      serial,
      class_key: offer ? offer.code : 'welcome',
      org_name: org,
      description: settings.pass_description,
      title: offer ? (ar ? offer.title_ar : offer.title_en) : org,
      body: offer
        ? ar
          ? offer.body_ar
          : offer.body_en
        : settings.pass_description,
      code: offer?.coupon_code ?? offer?.code ?? serial,
      terms,
      branch_name: fence.name,
      latitude: fence.latitude,
      longitude: fence.longitude,
      radius_m: Math.min(fence.radius_m, offer?.radius_m ?? fence.radius_m),
      valid_to: until,
      brand_color: settings.pass_brand_color,
      text_color: settings.pass_text_color,
      link_url: offer?.link_url ?? fence.website,
      images: await this.assets.images(),
      logo_url: urls.logo_url,
      hero_url: urls.hero_url,
      voided: extra.voided === true,
      web_service_url: webService,
      auth_token: webService ? passAuthToken(serial) : null,
    };
  }

  /*
   * The pass content as it is NOW, for an already issued pass (same serial,
   * same expiry): the Apple "latest version" download and the Google PATCH
   * both use it. A pass whose branch fence is off, or whose offer is off, is
   * built as voided.
   */
  async inputForPass(pass: PassRow): Promise<PassInput> {
    const settings = await this.settings.get();
    const sub = await this.consent.bySubscriberId(pass.subscriber_id);
    let offer: OfferRow | null = null;

    if (pass.offer_id) {
      try {
        offer = await this.offers.get(pass.offer_id);
      } catch {
        offer = null;
      }
    }

    if (!pass.branch_id) {
      throw new NotFoundException({
        code: 'GEO_BRANCH_NOT_FOUND',
        message: 'The pass has no branch.',
      });
    }

    let fence = await this.settings.activeFenceById(pass.branch_id);
    let voided =
      pass.status === 'voided' ||
      (pass.offer_id !== null && (offer === null || !offer.is_active));

    if (!fence) {
      const view = await this.settings.fenceView(pass.branch_id);

      voided = true;
      fence = {
        branch_id: view.branch_id,
        code: view.code,
        name: view.name,
        latitude: Number(view.latitude ?? 0),
        longitude: Number(view.longitude ?? 0),
        radius_m: view.radius_m ?? settings.default_radius_m,
        phone: view.phone,
        address: view.address,
        website: view.website,
      };
    }

    return this.passInput(
      pass.locale,
      sub.erased_at ? null : sub.id,
      fence,
      offer,
      settings,
      {
        serial: pass.serial,
        validTo: pass.expires_at ? new Date(pass.expires_at) : undefined,
        voided,
      },
    );
  }

  /* --------------------------- links for the client --------------------------- */

  async links(
    sub: SubscriberRow,
    fence: ActiveFence,
    offerId: string | null,
  ): Promise<WalletLinks> {
    const settings = await this.settings.get();
    const allowed = await this.consent.hasPurpose(sub.id, 'wallet_pass');
    const apple = allowed
      ? await this.appleProvider(settings.wallet_mock_enabled)
      : null;
    const google = allowed
      ? await this.googleProvider(settings.wallet_mock_enabled)
      : null;
    const ticket = (platform: 'apple' | 'google'): string =>
      signTicket({
        k: 'dl',
        s: sub.id,
        b: fence.branch_id,
        o: offerId ?? undefined,
        p: platform,
        exp: ticketExp(DOWNLOAD_TTL_SECONDS),
      });

    return {
      vcard_url: `${API_PREFIX}/public/geo/branches/${encodeURIComponent(fence.code)}/contact.vcf`,
      apple_pass_url: apple
        ? `${API_PREFIX}/public/geo/wallet/apple/${ticket('apple')}`
        : null,
      google_wallet_url: google
        ? `${API_PREFIX}/public/geo/wallet/google/${ticket('google')}`
        : null,
      apple_mode: apple ? apple.mode : null,
      google_mode: google ? google.mode : null,
      expires_in_seconds: DOWNLOAD_TTL_SECONDS,
    };
  }

  private async openTicket(ticket: string, platform: 'apple' | 'google') {
    const payload = verifyTicket(ticket, 'dl');

    if (!payload || payload.p !== platform || !payload.b) {
      throw new UnauthorizedException({
        code: 'GEO_LINK_EXPIRED',
        message: 'The download link expired. Open the page again.',
      });
    }

    const sub = await this.consent.bySubscriberId(payload.s);

    if (
      sub.erased_at ||
      !(await this.consent.hasPurpose(sub.id, 'wallet_pass'))
    ) {
      throw new UnauthorizedException({
        code: 'GEO_WALLET_CONSENT_REQUIRED',
        message: 'The wallet pass consent is not active.',
      });
    }

    const fence = await this.settings.activeFenceById(payload.b);

    if (!fence) {
      throw new NotFoundException({
        code: 'GEO_BRANCH_NOT_FOUND',
        message: 'This branch is not available.',
      });
    }

    return { sub, fence, offerId: payload.o ?? null };
  }

  private async logPass(
    sub: SubscriberRow,
    offerId: string | null,
    branchId: string,
    platform: 'apple' | 'google',
    input: PassInput,
    mode: 'real' | 'mock',
    extra: { pass_type_id: string | null; external_id: string | null },
  ): Promise<void> {
    await this.db()('mkt_geo_passes').withSchema(APP).insert({
      subscriber_id: sub.id,
      offer_id: offerId,
      branch_id: branchId,
      platform,
      serial: input.serial,
      mode,
      expires_at: input.valid_to,
      locale: sub.locale,
      pass_type_id: extra.pass_type_id,
      external_id: extra.external_id,
    });
  }

  /* GET /public/geo/wallet/apple/:ticket */
  async applePass(ticket: string) {
    const { sub, fence, offerId } = await this.openTicket(ticket, 'apple');
    const settings = await this.settings.get();
    const provider = await this.appleProvider(settings.wallet_mock_enabled);

    if (!provider) {
      throw new ServiceUnavailableException({
        code: 'GEO_WALLET_NOT_CONFIGURED',
        message: 'Apple Wallet is not set up yet.',
      });
    }

    const offer = await this.bestOffer(fence, offerId);
    const input = await this.passInput(
      sub.locale,
      sub.id,
      fence,
      offer,
      settings,
    );
    const built = await provider.build(input);

    await this.logPass(
      sub,
      offer ? offer.id : null,
      fence.branch_id,
      'apple',
      input,
      provider.mode,
      {
        pass_type_id: provider.passTypeId,
        external_id: null,
      },
    );

    return {
      buffer: built.buffer,
      filename: `${fence.code}-offer.pkpass`,
      signed: built.signed,
      mode: provider.mode,
    };
  }

  /* GET /public/geo/wallet/google/:ticket */
  async googleLink(ticket: string) {
    const { sub, fence, offerId } = await this.openTicket(ticket, 'google');
    const settings = await this.settings.get();
    const provider = await this.googleProvider(settings.wallet_mock_enabled);

    if (!provider) {
      throw new ServiceUnavailableException({
        code: 'GEO_WALLET_NOT_CONFIGURED',
        message: 'Google Wallet is not set up yet.',
      });
    }

    const offer = await this.bestOffer(fence, offerId);
    const input = await this.passInput(
      sub.locale,
      sub.id,
      fence,
      offer,
      settings,
    );
    const built = await provider.saveUrl(input);

    await this.logPass(
      sub,
      offer ? offer.id : null,
      fence.branch_id,
      'google',
      input,
      provider.mode,
      {
        pass_type_id: null,
        external_id: googleObjectId(provider.issuerId, input.serial),
      },
    );

    return { save_url: built.url, mode: provider.mode };
  }

  /* admin preview: always works (falls back to the mock), nothing is logged */
  async preview(
    kind: 'apple' | 'google',
    branchId: string,
    offerId: string | null,
  ): Promise<ApplePreview | GooglePreview> {
    const fence = await this.settings.activeFenceById(branchId);

    if (!fence) {
      throw new NotFoundException({
        code: 'GEO_BRANCH_NOT_FOUND',
        message: 'The branch is not an active fence (needs coordinates).',
      });
    }

    const settings = await this.settings.get();
    const offer = await this.bestOffer(fence, offerId);
    const input = await this.passInput('ar', null, fence, offer, settings, {
      preview: true,
    });

    if (kind === 'apple') {
      const provider =
        (await this.appleProvider(true)) ?? new MockApplePassProvider();
      const built = await provider.build(input);

      return {
        kind: 'apple',
        mode: provider.mode,
        signed: built.signed,
        buffer: built.buffer,
        filename: `${fence.code}-preview.pkpass`,
      };
    }

    const provider =
      (await this.googleProvider(true)) ?? new MockGooglePassProvider();
    const built = await provider.saveUrl(input);

    return { kind: 'google', mode: provider.mode, save_url: built.url };
  }
}
