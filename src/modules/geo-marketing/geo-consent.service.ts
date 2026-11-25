import { createHash, randomInt, timingSafeEqual } from 'crypto';

import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import { CustomersService } from '../crm/customers/customers.service';
import { rowsOf } from '../marketing/common/mkt-util';
import { ConsentsService } from '../marketing/consents/consents.service';
import type { MessageChannel } from '../marketing/marketing.constants';
import { SuppressionsService } from '../marketing/suppressions/suppressions.service';

import { GeoDeliveryService } from './geo-delivery.service';
import { GeoPassEvents } from './geo-pass-events.service';
import { GeoRateLimiter } from './geo-rate-limiter.service';
import { GeoSettingsService } from './geo-settings.service';
import {
  hashToken,
  maskEmail,
  maskPhone,
  newDeviceToken,
  signTicket,
  ticketExp,
  verifyTicket,
} from './geo-util';
import type {
  ConsentChoiceDto,
  ListSubscribersQueryDto,
  PhoneRequestDto,
  PhoneVerifyDto,
  SubscribeDto,
  UpdateConsentsDto,
} from './dto/geo.dto';
import {
  APP,
  CHANNEL_PURPOSE,
  GEO_PURPOSES,
  PURPOSE_CHANNEL,
  TOKEN_SHAPE,
} from './geo.constants';
import type { GeoPurpose, SubscriberSource } from './geo.constants';
import type {
  ConsentTextRow,
  GeoConsentRow,
  PurposeState,
  SubscriberRow,
} from './geo.types';

const MINUTE = 60_000;
const CODE_TTL_MINUTES = 10;
const MAX_CODE_ATTEMPTS = 5;
const PROOF_TTL_SECONDS = 15 * 60;

export interface SubscribeContext {
  /* the branch (from the QR table or the branch_code) */
  branchId: string;
  tableId: string | null;
  source: SubscriberSource;
  ip: string;
  userAgent: string | null;
  /* the device token of an existing subscription, if the client sent one */
  existingToken: string | null;
}

export interface SubscribeResult {
  subscriber_id: string;
  /* shown ONCE; null when the client re-used its existing token */
  device_token: string | null;
  phone_verified: boolean;
  customer_linked: boolean;
  consents: PurposeState[];
}

export interface MyState {
  subscriber_id: string;
  locale: 'ar' | 'en';
  phone_masked: string | null;
  phone_verified: boolean;
  email_masked: string | null;
  customer_linked: boolean;
  consents: PurposeState[];
}

interface CustomerLite {
  id: string;
  name: string;
  is_blacklisted: boolean;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/*
 * Subscribers and their consent. Every grant stores the wording VERSION and
 * its hash (evidence). Channel consent is mirrored into the marketing
 * module's append-only mkt_consents when the person is a CRM customer, so
 * campaigns, the suppression list and STOP handling see it.
 */
@Injectable()
export class GeoConsentService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: GeoSettingsService,
    private readonly customers: CustomersService,
    private readonly marketingConsents: ConsentsService,
    private readonly suppressions: SuppressionsService,
    private readonly delivery: GeoDeliveryService,
    private readonly limiter: GeoRateLimiter,
    private readonly passEvents: GeoPassEvents,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ phone proof ------------------------------ */

  async requestPhoneCode(dto: PhoneRequestDto, ip: string) {
    this.limiter.check(`code-ip:${ip}`, 10, 10 * MINUTE);

    const phone = await this.customers.parsePhone(dto.phone);

    this.limiter.check(`code-phone:${phone}`, 3, 10 * MINUTE);

    const fixed =
      process.env.NODE_ENV === 'production'
        ? undefined
        : process.env.GEO_OTP_FIXED_CODE;
    const code =
      fixed && /^\d{6}$/.test(fixed)
        ? fixed
        : String(randomInt(0, 1_000_000)).padStart(6, '0');
    const channel = dto.channel ?? 'sms';
    const locale = dto.locale ?? 'ar';
    const text =
      locale === 'ar'
        ? `رمز التحقق: ${code}. صالح ${CODE_TTL_MINUTES} دقائق. لا تشاركه مع أحد.`
        : `Your verification code is ${code}. Valid for ${CODE_TTL_MINUTES} minutes. Do not share it.`;

    await this.db()('mkt_geo_phone_codes')
      .withSchema(APP)
      .insert({
        phone,
        code_hash: sha256(`${phone}:${code}`),
        channel,
        expires_at: new Date(Date.now() + CODE_TTL_MINUTES * MINUTE),
        ip,
      });

    const sent = await this.delivery.sendText(channel, phone, text, null);

    if (!sent.ok) {
      throw new UnprocessableEntityException({
        code: 'GEO_CODE_SEND_FAILED',
        message: 'The verification code could not be sent. Try again later.',
      });
    }

    return {
      sent: true,
      expires_in_seconds: CODE_TTL_MINUTES * 60,
      resend_after_seconds: 60,
    };
  }

  async verifyPhone(dto: PhoneVerifyDto, ip: string) {
    this.limiter.check(`verify-ip:${ip}`, 30, 10 * MINUTE);

    const phone = await this.customers.parsePhone(dto.phone);
    const row = await this.db()('mkt_geo_phone_codes')
      .withSchema(APP)
      .where({ phone })
      .whereNull('consumed_at')
      .orderBy('created_at', 'desc')
      .select<
        { id: string; code_hash: string; attempts: number; expires_at: Date }[]
      >('id', 'code_hash', 'attempts', 'expires_at')
      .first();

    if (!row || new Date(row.expires_at).getTime() < Date.now()) {
      throw new UnprocessableEntityException({
        code: 'GEO_CODE_INVALID',
        message: 'The code is wrong or has expired. Request a new one.',
      });
    }

    if (row.attempts >= MAX_CODE_ATTEMPTS) {
      throw new HttpException(
        {
          code: 'GEO_CODE_LOCKED',
          message: 'Too many wrong attempts. Request a new code.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const given = Buffer.from(sha256(`${phone}:${dto.code}`));
    const stored = Buffer.from(row.code_hash);

    if (given.length !== stored.length || !timingSafeEqual(given, stored)) {
      await this.db()('mkt_geo_phone_codes')
        .withSchema(APP)
        .where({ id: row.id })
        .increment('attempts', 1);

      throw new UnprocessableEntityException({
        code: 'GEO_CODE_INVALID',
        message: 'The code is wrong or has expired. Request a new one.',
      });
    }

    await this.db()('mkt_geo_phone_codes')
      .withSchema(APP)
      .where({ id: row.id })
      .update({ consumed_at: this.db().fn.now() });

    return {
      phone,
      proof: signTicket({
        k: 'phone',
        s: phone,
        exp: ticketExp(PROOF_TTL_SECONDS),
      }),
      expires_in_seconds: PROOF_TTL_SECONDS,
    };
  }

  /* --------------------------------- subscribe --------------------------------- */

  private async assertEnabled(): Promise<void> {
    if (!(await this.settings.get()).enabled) {
      throw new ForbiddenException({
        code: 'GEO_DISABLED',
        message: 'Geo marketing is not enabled.',
      });
    }
  }

  private async validateChoices(
    choices: ConsentChoiceDto[],
  ): Promise<{ choice: ConsentChoiceDto; text: ConsentTextRow }[]> {
    if (choices.length === 0) {
      throw new UnprocessableEntityException({
        code: 'GEO_NO_CONSENT',
        message: 'Choose at least one thing you agree to.',
      });
    }

    const texts = await this.settings.currentTexts();
    const byPurpose = new Map(texts.map((t) => [t.purpose, t]));
    const seen = new Set<GeoPurpose>();
    const out: { choice: ConsentChoiceDto; text: ConsentTextRow }[] = [];

    for (const choice of choices) {
      const text = byPurpose.get(choice.purpose);

      if (!text || seen.has(choice.purpose)) {
        throw new UnprocessableEntityException({
          code: 'GEO_CONSENT_INVALID',
          message: 'A consent purpose is unknown or repeated.',
        });
      }

      if (text.version !== choice.version) {
        throw new ConflictException({
          code: 'GEO_CONSENT_TEXT_CHANGED',
          message:
            'The consent wording changed. Show the new text and ask again.',
          purpose: choice.purpose,
          current: {
            version: text.version,
            text_ar: text.text_ar,
            text_en: text.text_en,
          },
        });
      }

      seen.add(choice.purpose);
      out.push({ choice, text });
    }

    return out;
  }

  private async findCustomer(phone: string): Promise<CustomerLite | null> {
    const row = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ phone })
      .whereNull('anonymized_at')
      .whereNull('merged_into')
      .select<CustomerLite[]>('id', 'name', 'is_blacklisted')
      .first();

    return row ?? null;
  }

  async subscribe(
    dto: SubscribeDto,
    ctx: SubscribeContext,
  ): Promise<SubscribeResult> {
    await this.assertEnabled();
    this.limiter.check(`subscribe-ip:${ctx.ip}`, 20, 10 * MINUTE);

    const settings = await this.settings.get();
    const picked = await this.validateChoices(dto.consents);
    const existing = ctx.existingToken
      ? await this.byToken(ctx.existingToken)
      : null;
    const alreadyVerified =
      existing !== null &&
      existing.phone_verified &&
      existing.customer_id !== null;
    const has = (p: GeoPurpose): boolean =>
      picked.some((x) => x.choice.purpose === p);
    const wantsPhoneChannel = has('marketing_sms') || has('marketing_whatsapp');

    if (wantsPhoneChannel && !dto.phone && !alreadyVerified) {
      throw new UnprocessableEntityException({
        code: 'GEO_PHONE_REQUIRED',
        message: 'A phone number is required for SMS or WhatsApp offers.',
      });
    }

    if (has('marketing_email') && !dto.email) {
      throw new UnprocessableEntityException({
        code: 'GEO_EMAIL_REQUIRED',
        message: 'An e-mail address is required for e-mail offers.',
      });
    }

    let phone: string | null = null;
    let verified = false;

    if (dto.phone) {
      phone = await this.customers.parsePhone(dto.phone);

      const proof = dto.phone_proof
        ? verifyTicket(dto.phone_proof, 'phone')
        : null;

      verified = proof !== null && proof.s === phone;

      if (settings.require_phone_verification && !verified) {
        throw new UnprocessableEntityException({
          code: 'GEO_PHONE_NOT_VERIFIED',
          message:
            'Verify the phone number first (POST /public/geo/phone/request then /verify).',
        });
      }
    }

    /* only a VERIFIED phone may be tied to a customer file */
    let customer: CustomerLite | null =
      verified && phone ? await this.findCustomer(phone) : null;

    if (customer?.is_blacklisted) {
      throw new ForbiddenException({
        code: 'GEO_CUSTOMER_BLOCKED',
        message: 'This number cannot subscribe. Please contact the restaurant.',
      });
    }

    if (verified && phone && !customer && !has('data_processing')) {
      throw new UnprocessableEntityException({
        code: 'GEO_DATA_CONSENT_REQUIRED',
        message:
          'Agree to the data-processing text so the restaurant can keep your name and number.',
      });
    }

    /* a returning device that is already verified and linked keeps its customer */
    if (
      !customer &&
      !phone &&
      existing &&
      alreadyVerified &&
      existing.customer_id
    ) {
      customer = {
        id: existing.customer_id,
        name: existing.display_name ?? '',
        is_blacklisted: false,
      };
    }

    const locale = dto.locale ?? 'ar';
    const validityMonths = await this.consentValidityMonths();
    const crmVersion = await this.crmConsentVersion();
    const token = existing ? null : newDeviceToken();

    const subscriberId = await this.db().transaction(async (trx) => {
      if (verified && phone && !customer) {
        const [created] = await trx('crm_customers')
          .withSchema(APP)
          .insert({
            phone,
            name: dto.name?.trim() || `Guest ${phone.slice(-4)}`,
            acquisition_source: 'geo_marketing',
            consent_recorded_at: new Date(),
            consent_source: 'web',
            consent_version: crmVersion,
          })
          .returning<CustomerLite[]>(['id', 'name', 'is_blacklisted']);

        customer = created;
      }

      /* an existing device keeps what it already has unless the new call sends it */
      const fields: Record<string, unknown> = {
        locale,
        branch_id: ctx.branchId,
        table_id: ctx.tableId,
        last_seen_at: new Date(),
      };

      if (phone || !existing) {
        fields.phone = phone;
        fields.phone_verified = verified;
        fields.customer_id = customer ? customer.id : null;
      }

      if (dto.email || !existing) fields.email = dto.email ?? null;
      if (dto.name || !existing) fields.display_name = dto.name ?? null;

      let id: string;

      if (existing) {
        await trx('mkt_geo_subscribers')
          .withSchema(APP)
          .where({ id: existing.id })
          .update(fields);
        id = existing.id;
      } else {
        const [row] = await trx('mkt_geo_subscribers')
          .withSchema(APP)
          .insert({
            ...fields,
            token_hash: hashToken(token ?? ''),
            source: ctx.source,
          })
          .returning<{ id: string }[]>('id');

        id = row.id;
      }

      const current = await this.currentStates(id, trx);

      for (const { choice, text } of picked) {
        const state = current.get(choice.purpose);

        if (state?.granted && state.text_version === choice.version) continue;

        await trx('mkt_geo_consents')
          .withSchema(APP)
          .insert({
            subscriber_id: id,
            purpose: choice.purpose,
            status: 'granted',
            text_version: text.version,
            text_hash: text.text_hash,
            source: ctx.source,
            ip_address: ctx.ip.slice(0, 45),
            user_agent: ctx.userAgent ? ctx.userAgent.slice(0, 200) : null,
          });

        const channel = PURPOSE_CHANNEL[choice.purpose];

        if (channel && customer) {
          await trx('mkt_consents')
            .withSchema(APP)
            .insert({
              customer_id: customer.id,
              channel,
              status: 'granted',
              source: ctx.source,
              consent_text: locale === 'ar' ? text.text_ar : text.text_en,
              ip_address: ctx.ip.slice(0, 45),
              expires_at: validityMonths
                ? this.addMonths(validityMonths)
                : null,
            });
        }
      }

      return id;
    });

    const saved = await this.bySubscriberId(subscriberId);

    return {
      subscriber_id: subscriberId,
      device_token: token,
      phone_verified: saved.phone_verified,
      customer_linked: saved.customer_id !== null,
      consents: await this.states(subscriberId),
    };
  }

  private addMonths(months: number): Date {
    const d = new Date();

    d.setMonth(d.getMonth() + months);

    return d;
  }

  private async consentValidityMonths(): Promise<number | null> {
    const row = await this.db()('mkt_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<{ consent_validity_months: number | null }[]>(
        'consent_validity_months',
      )
      .first();

    return row?.consent_validity_months ?? null;
  }

  private async crmConsentVersion(): Promise<string | null> {
    const row = await this.db()('crm_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<{ consent_version: string | null }[]>('consent_version')
      .first();

    return row?.consent_version ?? null;
  }

  /* ------------------------------ authentication ------------------------------ */

  private async byToken(token: string): Promise<SubscriberRow | null> {
    if (!TOKEN_SHAPE.test(token)) return null;

    const row = await this.db()('mkt_geo_subscribers')
      .withSchema(APP)
      .where({ token_hash: hashToken(token) })
      .whereNull('erased_at')
      .select<SubscriberRow[]>('*')
      .first();

    return row ?? null;
  }

  /* "Authorization: Bearer geo_..." (a custom header would need a CORS change) */
  bearer(header: string | undefined): string | null {
    if (!header) return null;

    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());

    return match ? match[1] : null;
  }

  async authenticate(header: string | undefined): Promise<SubscriberRow> {
    const token = this.bearer(header);
    const row = token ? await this.byToken(token) : null;

    if (!row) {
      throw new UnauthorizedException({
        code: 'GEO_TOKEN_INVALID',
        message: 'The device is not subscribed. Subscribe again.',
      });
    }

    this.limiter.check(`sub:${row.id}`, 120, MINUTE);

    return row;
  }

  optionalSubscriber(
    header: string | undefined,
  ): Promise<SubscriberRow | null> {
    const token = this.bearer(header);

    return token ? this.byToken(token) : Promise.resolve(null);
  }

  async bySubscriberId(id: string): Promise<SubscriberRow> {
    const row = await this.db()('mkt_geo_subscribers')
      .withSchema(APP)
      .where({ id })
      .select<SubscriberRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'GEO_SUBSCRIBER_NOT_FOUND',
        message: 'Subscriber was not found.',
      });
    }

    return row;
  }

  /* ----------------------------------- state ----------------------------------- */

  private async currentStates(
    subscriberId: string,
    db: Knex | Knex.Transaction,
  ): Promise<Map<GeoPurpose, PurposeState>> {
    const result: unknown = await db.raw(
      `SELECT DISTINCT ON (purpose) purpose, status, text_version, recorded_at
         FROM ${APP}.mkt_geo_consents
        WHERE subscriber_id = ?
        ORDER BY purpose, seq DESC`,
      [subscriberId],
    );
    const rows = rowsOf<{
      purpose: GeoPurpose;
      status: 'granted' | 'withdrawn';
      text_version: number | null;
      recorded_at: Date;
    }>(result);

    return new Map(
      rows.map((r): [GeoPurpose, PurposeState] => [
        r.purpose,
        {
          purpose: r.purpose,
          granted: r.status === 'granted',
          text_version: r.text_version,
          recorded_at: r.recorded_at,
        },
      ]),
    );
  }

  async states(subscriberId: string): Promise<PurposeState[]> {
    const map = await this.currentStates(subscriberId, this.db());

    return GEO_PURPOSES.map(
      (purpose): PurposeState =>
        map.get(purpose) ?? {
          purpose,
          granted: false,
          text_version: null,
          recorded_at: null,
        },
    );
  }

  async hasPurpose(
    subscriberId: string,
    purpose: GeoPurpose,
  ): Promise<boolean> {
    const map = await this.currentStates(subscriberId, this.db());

    return map.get(purpose)?.granted === true;
  }

  async myState(sub: SubscriberRow): Promise<MyState> {
    return {
      subscriber_id: sub.id,
      locale: sub.locale,
      phone_masked: maskPhone(sub.phone),
      phone_verified: sub.phone_verified,
      email_masked: maskEmail(sub.email),
      customer_linked: sub.customer_id !== null,
      consents: await this.states(sub.id),
    };
  }

  /* ------------------------------- change consent ------------------------------- */

  async updateConsents(
    sub: SubscriberRow,
    dto: UpdateConsentsDto,
    ip: string,
    userAgent: string | null,
  ): Promise<MyState> {
    const grants = dto.grant ? await this.validateChoices(dto.grant) : [];

    for (const { choice, text } of grants) {
      const channel = PURPOSE_CHANNEL[choice.purpose];

      if (
        (channel === 'sms' || channel === 'whatsapp') &&
        !(sub.phone_verified && sub.customer_id)
      ) {
        throw new UnprocessableEntityException({
          code: 'GEO_PHONE_NOT_VERIFIED',
          message:
            'SMS and WhatsApp offers need a verified phone number. Subscribe again with the code.',
        });
      }

      await this.db()('mkt_geo_consents')
        .withSchema(APP)
        .insert({
          subscriber_id: sub.id,
          purpose: choice.purpose,
          status: 'granted',
          text_version: text.version,
          text_hash: text.text_hash,
          source: 'pwa',
          ip_address: ip.slice(0, 45),
          user_agent: userAgent ? userAgent.slice(0, 200) : null,
        });

      if (channel && sub.customer_id) {
        await this.db()('mkt_consents')
          .withSchema(APP)
          .insert({
            customer_id: sub.customer_id,
            channel,
            status: 'granted',
            source: 'app',
            consent_text: sub.locale === 'ar' ? text.text_ar : text.text_en,
            ip_address: ip.slice(0, 45),
          });
      }
    }

    if (dto.withdraw && dto.withdraw.length > 0) {
      await this.withdrawPurposes(
        sub,
        dto.withdraw,
        'customer_request',
        ip,
        userAgent,
      );
    }

    return this.myState(sub);
  }

  /*
   * Appends a "withdrawn" row for each purpose and, for channel purposes,
   * withdraws the marketing consent of the linked customer too.
   */
  async withdrawPurposes(
    sub: SubscriberRow,
    purposes: readonly GeoPurpose[],
    source: string,
    ip: string | null,
    userAgent: string | null,
    reason = 'geo marketing withdrawal',
  ): Promise<void> {
    const current = await this.currentStates(sub.id, this.db());
    let walletRevoked = false;

    for (const purpose of new Set(purposes)) {
      if (purpose === 'wallet_pass' && current.get(purpose)?.granted === true)
        walletRevoked = true;

      if (current.get(purpose)?.granted === true) {
        await this.db()('mkt_geo_consents')
          .withSchema(APP)
          .insert({
            subscriber_id: sub.id,
            purpose,
            status: 'withdrawn',
            source,
            ip_address: ip ? ip.slice(0, 45) : null,
            user_agent: userAgent ? userAgent.slice(0, 200) : null,
          });
      }

      const channel = PURPOSE_CHANNEL[purpose];

      if (channel && sub.customer_id) {
        await this.marketingConsents.withdraw(
          sub.customer_id,
          channel,
          source,
          reason.slice(0, 200),
          null,
        );
      }
    }

    /* the wallet consent is gone: the person's passes are voided (Apple voided, Google INACTIVE) */
    if (walletRevoked)
      await this.passEvents.revoked(sub.id, 'consent_withdrawn');
  }

  /* the public opt-out page and the STOP keyword: channel list or everything */
  async optOut(
    sub: SubscriberRow,
    channels: readonly MessageChannel[] | 'all',
    source: string,
  ): Promise<{ withdrawn: GeoPurpose[] }> {
    const purposes: GeoPurpose[] =
      channels === 'all'
        ? GEO_PURPOSES.filter((p) => p !== 'data_processing')
        : channels.map((c) => CHANNEL_PURPOSE[c]);

    await this.withdrawPurposes(sub, purposes, source, null, null);

    if (sub.customer_id) {
      if (channels === 'all') {
        await this.suppressions.addSilently(
          'customer',
          sub.customer_id,
          'all',
          'unsubscribed',
          source,
        );
      } else {
        for (const c of channels) {
          await this.suppressions.addSilently(
            'customer',
            sub.customer_id,
            c,
            'unsubscribed',
            source,
          );
        }
      }
    }

    return { withdrawn: purposes };
  }

  /* subscribers that share a phone number (STOP replies reach all of them) */
  byPhone(phone: string): Promise<SubscriberRow[]> {
    return this.db()('mkt_geo_subscribers')
      .withSchema(APP)
      .where({ phone })
      .whereNull('erased_at')
      .select<SubscriberRow[]>('*');
  }

  /* ----------------------------------- erase ----------------------------------- */

  /*
   * Right to erasure: consent evidence rows stay (append-only, no personal
   * data in them except the IP), everything else about the person goes, and the
   * device token stops working. The CRM customer file is NOT touched here
   * (use the CRM DSAR flow).
   */
  async erase(subscriberId: string, source: string): Promise<void> {
    const sub = await this.bySubscriberId(subscriberId);

    await this.withdrawPurposes(
      sub,
      GEO_PURPOSES.filter((p) => p !== 'data_processing'),
      source,
      null,
      null,
    );

    await this.db().transaction(async (trx) => {
      await trx('mkt_geo_deliveries')
        .withSchema(APP)
        .where({ subscriber_id: subscriberId })
        .delete();
      await trx('mkt_geo_pings')
        .withSchema(APP)
        .where({ subscriber_id: subscriberId })
        .delete();
      await trx('mkt_geo_subscribers')
        .withSchema(APP)
        .where({ id: subscriberId })
        .update({
          token_hash: sha256(`erased:${subscriberId}:${Date.now()}`),
          phone: null,
          phone_verified: false,
          email: null,
          display_name: null,
          customer_id: null,
          table_id: null,
          erased_at: trx.fn.now(),
        });
    });

    /* passes are kept (a serial number is no personal data) but voided, so the phone stops showing them */
    await this.passEvents.revoked(subscriberId, 'erased');
  }

  /* ---------------------------------- admin ---------------------------------- */

  async adminList(query: ListSubscribersQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const build = (): Knex.QueryBuilder => {
      const q = this.db()('mkt_geo_subscribers as s')
        .withSchema(APP)
        .whereNull('s.erased_at');

      if (query.q) {
        const like = `%${query.q}%`;

        void q.where((w) => {
          void w
            .whereILike('s.phone', like)
            .orWhereILike('s.display_name', like)
            .orWhereILike('s.email', like);
        });
      }

      if (query.purpose) {
        void q.whereRaw(
          `(SELECT c.status FROM ${APP}.mkt_geo_consents c
             WHERE c.subscriber_id = s.id AND c.purpose = ? ORDER BY c.seq DESC LIMIT 1) = 'granted'`,
          [query.purpose],
        );
      }

      return q;
    };
    const rows = await build()
      .select<SubscriberRow[]>('s.*')
      .orderBy('s.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);
    const total = await build()
      .count<{ count: string }[]>({ count: '*' })
      .first();

    return {
      items: rows.map((r) => ({
        id: r.id,
        display_name: r.display_name,
        phone_masked: maskPhone(r.phone),
        phone_verified: r.phone_verified,
        email_masked: maskEmail(r.email),
        customer_id: r.customer_id,
        locale: r.locale,
        branch_id: r.branch_id,
        source: r.source,
        created_at: r.created_at,
        last_ping_at: r.last_ping_at,
      })),
      total: Number(total?.count ?? 0),
      page,
      limit,
    };
  }

  async adminGet(id: string) {
    const sub = await this.bySubscriberId(id);
    const history = await this.db()('mkt_geo_consents')
      .withSchema(APP)
      .where({ subscriber_id: id })
      .select<GeoConsentRow[]>('*')
      .orderBy('seq', 'desc');

    return {
      id: sub.id,
      display_name: sub.display_name,
      phone_masked: maskPhone(sub.phone),
      phone_verified: sub.phone_verified,
      email_masked: maskEmail(sub.email),
      customer_id: sub.customer_id,
      locale: sub.locale,
      branch_id: sub.branch_id,
      source: sub.source,
      created_at: sub.created_at,
      last_ping_at: sub.last_ping_at,
      erased_at: sub.erased_at,
      consents: await this.states(id),
      history,
    };
  }
}
