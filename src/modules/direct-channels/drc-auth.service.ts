import { randomInt, timingSafeEqual } from 'node:crypto';

import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Inject,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import { CustomersService } from '../crm/customers/customers.service';

import type {
  GuestSessionDto,
  OtpRequestDto,
  OtpVerifyDto,
} from './dto/drc-public.dto';
import {
  ACCESS_TTL_MINUTES,
  APP,
  DRC_OTP_PROVIDER,
  GUEST_TTL_HOURS,
  OTP_TTL_MINUTES,
  REFRESH_TTL_DAYS,
  SlidingLimiter,
  newToken,
  sha256,
} from './drc.constants';
import type { CustomerChannel } from './drc.constants';
import type { DrcSessionContext } from './drc.types';
import type { OtpProvider } from './providers/drc-providers';

const MINUTE = 60_000;
const MAX_OTP_ATTEMPTS = 5;

interface SessionRow {
  id: string;
  kind: 'guest' | 'customer';
  customer_id: string | null;
  channel: CustomerChannel;
  access_expires_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
}

interface OtpRow {
  id: string;
  code_hash: string;
  attempts: number;
  expires_at: Date;
}

interface CustomerLite {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  is_blacklisted: boolean;
}

export interface SessionTokens {
  access_token: string;
  refresh_token: string | null;
  access_expires_at: Date;
  expires_at: Date;
}

/*
 * Customer / guest sessions (BR-DRC-09). The staff `sec_sessions` table is
 * bound to `sec_users`, so the customer sessions live in `drc_sessions` with
 * the same shape: an opaque access token (30 min) + a rotating refresh token
 * (30 days); only SHA-256 hashes are stored; a replayed refresh token revokes
 * the session. Guests get a 12 h access token and no refresh token.
 */
@Injectable()
export class DrcAuthService {
  private readonly limiter = new SlidingLimiter();

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly customers: CustomersService,
    @Inject(DRC_OTP_PROVIDER) private readonly otp: OtpProvider,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* 429 DRC_RATE_LIMITED */
  throttle(key: string, limit: number, windowMs = MINUTE): void {
    if (!this.limiter.allow(key, limit, windowMs)) {
      throw new HttpException(
        {
          code: 'DRC_RATE_LIMITED',
          message: 'Too many requests. Please wait a moment and try again.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  sweep(): void {
    this.limiter.sweep();
  }

  /* ---------------- session lookup (guards) ---------------- */

  async resolve(header: string | undefined): Promise<DrcSessionContext> {
    const token = /^Bearer (drc_[A-Za-z0-9_-]{20,80})$/.exec(header ?? '')?.[1];

    if (!token) {
      throw new UnauthorizedException({
        code: 'DRC_UNAUTHENTICATED',
        message: 'Send the session token as "Authorization: Bearer drc_...".',
      });
    }

    const row = await this.db()('drc_sessions')
      .withSchema(APP)
      .where({ access_hash: sha256(token) })
      .select<SessionRow[]>(
        'id',
        'kind',
        'customer_id',
        'channel',
        'access_expires_at',
        'expires_at',
        'revoked_at',
      )
      .first();

    if (
      !row ||
      row.revoked_at !== null ||
      row.access_expires_at.getTime() < Date.now()
    ) {
      throw new UnauthorizedException({
        code: 'DRC_SESSION_EXPIRED',
        message: 'The session has expired. Refresh it or sign in again.',
      });
    }

    void this.db()('drc_sessions')
      .withSchema(APP)
      .where({ id: row.id })
      .update({ last_seen_at: new Date() })
      .catch(() => undefined);

    return {
      id: row.id,
      kind: row.kind,
      customer_id: row.customer_id,
      channel: row.channel,
    };
  }

  /* ---------------- guest ---------------- */

  async guest(dto: GuestSessionDto, ip: string) {
    this.throttle(`guest:${ip}`, 20);

    const tokens = await this.createSession({
      kind: 'guest',
      customerId: null,
      channel: dto.channel ?? 'web',
      deviceId: dto.device_id ?? null,
      ip,
    });

    return { ...tokens, kind: 'guest' as const, customer: null };
  }

  /* ---------------- OTP ---------------- */

  async requestOtp(dto: OtpRequestDto, ip: string) {
    this.throttle(`otp-ip:${ip}`, 10);

    const phone = await this.customers.parsePhone(dto.phone);

    this.throttle(`otp-phone:${phone}`, 3, 10 * MINUTE);

    const code =
      this.otp.fixedCode() ?? String(randomInt(0, 1_000_000)).padStart(6, '0');

    await this.db()('drc_otp_codes')
      .withSchema(APP)
      .insert({
        phone,
        code_hash: sha256(`${phone}:${code}`),
        expires_at: new Date(Date.now() + OTP_TTL_MINUTES * MINUTE),
        ip,
      });
    await this.otp.send(phone, code, dto.locale ?? 'ar');

    return {
      sent: true,
      expires_in_seconds: OTP_TTL_MINUTES * 60,
      resend_after_seconds: 60,
    };
  }

  async verifyOtp(dto: OtpVerifyDto, ip: string) {
    this.throttle(`otp-verify-ip:${ip}`, 30);

    const phone = await this.customers.parsePhone(dto.phone);
    const otp = await this.db()('drc_otp_codes')
      .withSchema(APP)
      .where({ phone })
      .whereNull('consumed_at')
      .orderBy('created_at', 'desc')
      .select<OtpRow[]>('id', 'code_hash', 'attempts', 'expires_at')
      .first();

    if (!otp || otp.expires_at.getTime() < Date.now()) {
      throw new UnprocessableEntityException({
        code: 'DRC_OTP_INVALID',
        message: 'The code is wrong or has expired. Request a new one.',
      });
    }

    if (otp.attempts >= MAX_OTP_ATTEMPTS) {
      throw new HttpException(
        {
          code: 'DRC_OTP_LOCKED',
          message: 'Too many wrong attempts. Request a new code.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const given = Buffer.from(sha256(`${phone}:${dto.code}`));
    const stored = Buffer.from(otp.code_hash);

    if (given.length !== stored.length || !timingSafeEqual(given, stored)) {
      await this.db()('drc_otp_codes')
        .withSchema(APP)
        .where({ id: otp.id })
        .increment('attempts', 1);

      throw new UnprocessableEntityException({
        code: 'DRC_OTP_INVALID',
        message: 'The code is wrong or has expired. Request a new one.',
      });
    }

    let customer = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ phone })
      .whereNull('anonymized_at')
      .whereNull('merged_into')
      .select<CustomerLite[]>('id', 'name', 'phone', 'email', 'is_blacklisted')
      .first();

    if (!customer) {
      /* registration: the code stays valid until the person gives name + consent */
      if (!dto.name || dto.consent_given !== true) {
        throw new UnprocessableEntityException({
          code: 'DRC_REGISTRATION_REQUIRED',
          message:
            'This phone has no account yet. Send name and consent_given=true with the same code.',
          fields: ['name', 'consent_given'],
        });
      }

      const version = await this.db()('crm_settings')
        .withSchema(APP)
        .where({ id: 1 })
        .select<{ consent_version: string | null }[]>('consent_version')
        .first();
      const [created] = await this.db()('crm_customers')
        .withSchema(APP)
        .insert({
          phone,
          name: dto.name.trim(),
          acquisition_source: dto.channel ?? 'web',
          consent_recorded_at: new Date(),
          consent_source: dto.channel === 'app' ? 'mobile' : 'web',
          consent_version: version?.consent_version ?? null,
        })
        .returning<CustomerLite[]>([
          'id',
          'name',
          'phone',
          'email',
          'is_blacklisted',
        ]);

      customer = created;
    }

    if (customer.is_blacklisted) {
      throw new ForbiddenException({
        code: 'DRC_CUSTOMER_BLOCKED',
        message:
          'This account cannot place online orders. Please contact the restaurant.',
      });
    }

    await this.db()('drc_otp_codes')
      .withSchema(APP)
      .where({ id: otp.id })
      .update({ consumed_at: new Date() });

    const tokens = await this.createSession({
      kind: 'customer',
      customerId: customer.id,
      channel: dto.channel ?? 'web',
      deviceId: dto.device_id ?? null,
      ip,
    });

    if (dto.merge_guest_token)
      await this.mergeGuestCart(dto.merge_guest_token, tokens);

    return {
      ...tokens,
      kind: 'customer' as const,
      customer: {
        id: customer.id,
        name: customer.name,
        phone: customer.phone,
        email: customer.email,
      },
    };
  }

  /* the guest's open cart follows the person into the new session */
  private async mergeGuestCart(
    guestToken: string,
    tokens: SessionTokens,
  ): Promise<void> {
    const token = /^drc_[A-Za-z0-9_-]{20,80}$/.test(guestToken)
      ? guestToken
      : null;

    if (!token) return;

    const guest = await this.db()('drc_sessions')
      .withSchema(APP)
      .where({ access_hash: sha256(token), kind: 'guest' })
      .whereNull('revoked_at')
      .select<{ id: string }[]>('id')
      .first();
    const target = await this.db()('drc_sessions')
      .withSchema(APP)
      .where({ access_hash: sha256(tokens.access_token) })
      .select<{ id: string }[]>('id')
      .first();

    if (!guest || !target) return;

    const hasOpen = await this.db()('drc_carts')
      .withSchema(APP)
      .where({ session_id: target.id, status: 'open' })
      .select<{ id: string }[]>('id')
      .first();

    if (hasOpen) return;

    await this.db()('drc_carts')
      .withSchema(APP)
      .where({ session_id: guest.id, status: 'open' })
      .update({ session_id: target.id, updated_at: new Date() });
  }

  /* ---------------- refresh / logout ---------------- */

  async refresh(refreshToken: string, ip: string) {
    this.throttle(`refresh:${ip}`, 30);

    const hash = sha256(refreshToken);
    const result = await this.db().transaction(async (trx) => {
      const row = await trx('drc_sessions')
        .withSchema(APP)
        .where({ refresh_hash: hash })
        .forUpdate()
        .select<SessionRow[]>(
          'id',
          'kind',
          'customer_id',
          'channel',
          'access_expires_at',
          'expires_at',
          'revoked_at',
        )
        .first();

      if (
        !row ||
        row.revoked_at !== null ||
        row.expires_at.getTime() < Date.now()
      ) {
        return null;
      }

      const access = `drc_${newToken(24)}`;
      const refresh = `drc_${newToken(32)}`;
      const accessExpires = new Date(Date.now() + ACCESS_TTL_MINUTES * MINUTE);

      await trx('drc_sessions')
        .withSchema(APP)
        .where({ id: row.id })
        .update({
          access_hash: sha256(access),
          access_expires_at: accessExpires,
          refresh_hash: sha256(refresh),
          last_seen_at: new Date(),
        });

      return {
        access_token: access,
        refresh_token: refresh,
        access_expires_at: accessExpires,
        expires_at: row.expires_at,
      };
    });

    if (!result) {
      /* a replayed (already rotated) refresh token cannot be told apart from a wrong one: just refuse */
      throw new UnauthorizedException({
        code: 'DRC_SESSION_EXPIRED',
        message: 'The session has expired. Sign in again.',
      });
    }

    return result;
  }

  async logout(sessionId: string): Promise<{ revoked: true }> {
    await this.db()('drc_sessions')
      .withSchema(APP)
      .where({ id: sessionId })
      .whereNull('revoked_at')
      .update({ revoked_at: new Date() });

    return { revoked: true };
  }

  /* ---------------- helpers ---------------- */

  async createSession(input: {
    kind: 'guest' | 'customer';
    customerId: string | null;
    channel: CustomerChannel;
    deviceId: string | null;
    ip: string;
  }): Promise<SessionTokens> {
    const access = `drc_${newToken(24)}`;
    const refresh = input.kind === 'customer' ? `drc_${newToken(32)}` : null;
    const now = Date.now();
    const accessExpires = new Date(
      now +
        (input.kind === 'guest'
          ? GUEST_TTL_HOURS * 60 * MINUTE
          : ACCESS_TTL_MINUTES * MINUTE),
    );
    const expires = new Date(
      now +
        (input.kind === 'guest'
          ? GUEST_TTL_HOURS * 60 * MINUTE
          : REFRESH_TTL_DAYS * 24 * 60 * MINUTE),
    );

    await this.db()('drc_sessions')
      .withSchema(APP)
      .insert({
        kind: input.kind,
        customer_id: input.customerId,
        channel: input.channel,
        device_id: input.deviceId,
        access_hash: sha256(access),
        access_expires_at: accessExpires,
        refresh_hash: refresh ? sha256(refresh) : null,
        expires_at: expires,
        ip: input.ip,
      });

    return {
      access_token: access,
      refresh_token: refresh,
      access_expires_at: accessExpires,
      expires_at: expires,
    };
  }

  /* housekeeping (job): old OTP codes and expired sessions */
  async cleanup(): Promise<void> {
    await this.db()('drc_otp_codes')
      .withSchema(APP)
      .where('created_at', '<', new Date(Date.now() - 24 * 60 * MINUTE))
      .delete();
    await this.db()('drc_sessions')
      .withSchema(APP)
      .where('expires_at', '<', new Date(Date.now() - 7 * 24 * 60 * MINUTE))
      .delete();
  }
}
