import { Injectable } from '@nestjs/common';

import { AuthService } from '../../auth/auth.service';
import type { LoginResponse } from '../../auth/auth.types';
import { DatabaseService } from '../../database/database.service';

import { CentralActivationConfig } from './central-activation.config';
import { JwsError, parseJws, verifyJws } from './central-jws';
import { CentralKeysService } from './central-keys.service';
import { CentralProvisioningService } from './central-provisioning.service';
import { problem } from './central-problem';
import { typed } from './central-typed';

const HANDOFF_TYP = 'ow-handoff+jwt';
const ISSUER = 'onsetway-activation';
const SKEW_SECONDS = 30;

export interface HandoffResult {
  login: LoginResponse;
  /* The owner has no password yet: the front end must ask for one. */
  must_set_password: boolean;
}

/*
 * POST /handoff/exchange: the browser arrives from Central's client portal
 * with a 60 s signed token (#handoff=...). We verify it with Central's public
 * keys, use its jti once, and open a normal RMS session for the owner. MFA is
 * not skipped: the owner gets the same challenge as a password login.
 */
@Injectable()
export class CentralHandoffService {
  constructor(
    private readonly config: CentralActivationConfig,
    private readonly keys: CentralKeysService,
    private readonly provisioning: CentralProvisioningService,
    private readonly auth: AuthService,
    private readonly databaseService: DatabaseService,
  ) {}

  async exchange(token: unknown, clientIp?: string): Promise<HandoffResult> {
    if (!this.config.enabled) {
      throw problem(404, 'not_found', 'Central activation is not enabled.');
    }

    if (
      typeof token !== 'string' ||
      token.length === 0 ||
      token.length > 4000
    ) {
      throw problem(422, 'validation_failed', 'token is required.', {
        token: ['required'],
      });
    }

    const payload = await this.verifyToken(token);

    const email = String(payload.email).trim().toLowerCase();

    const db = this.databaseService.getConnection();

    const user = await typed<
      | {
          id: string;
          status: string;
          password_hash: string | null;
          archived_at: Date | null;
        }
      | undefined
    >(
      db('sec_users')
        .withSchema('app')
        .whereRaw('lower(email) = ?', [email])
        .first('id', 'status', 'password_hash', 'archived_at'),
    );

    const isOwner = user
      ? await typed<unknown>(
          db('sec_user_scope_assignments as a')
            .withSchema('app')
            .join('sec_roles as r', 'r.id', 'a.role_id')
            .where('a.user_id', user.id)
            .where('r.code', 'OWNER')
            .whereNull('a.effective_to')
            .first('a.id'),
        )
      : null;

    if (!user || !isOwner || user.status !== 'active' || user.archived_at) {
      throw problem(401, 'signature_invalid', 'Owner not allowed to sign in.');
    }

    /* Single use. A replay inserts nothing. */
    const exp = Number(payload.exp);

    const inserted: unknown[] = await db('central_handoff_used')
      .withSchema('app')
      .insert({
        jti: String(payload.jti).slice(0, 100),
        expires_at: new Date((exp + 60) * 1000),
      })
      .onConflict('jti')
      .ignore()
      .returning('jti');

    if (inserted.length === 0) {
      throw problem(401, 'signature_invalid', 'Token already used.');
    }

    await db('central_handoff_used')
      .withSchema('app')
      .where('expires_at', '<', new Date())
      .delete();

    const login = await this.auth.loginByHandoff(user.id, clientIp);

    return { login, must_set_password: user.password_hash === null };
  }

  private async verifyToken(token: string): Promise<Record<string, unknown>> {
    let parsed;

    try {
      parsed = parseJws(token, HANDOFF_TYP);
    } catch (error) {
      throw problem(
        401,
        'signature_invalid',
        error instanceof JwsError ? error.message : 'Bad token.',
      );
    }

    const key = await this.keys.keyFor(parsed.kid);

    if (!key || !verifyJws(parsed, key)) {
      throw problem(401, 'signature_invalid', 'Token signature is invalid.');
    }

    const p = parsed.payload;
    const now = Math.floor(Date.now() / 1000);

    const exp = typeof p.exp === 'number' ? p.exp : NaN;

    if (
      p.iss !== ISSUER ||
      p.aud !== this.config.productCode ||
      typeof p.jti !== 'string' ||
      typeof p.email !== 'string' ||
      typeof p.tenant_ref !== 'string' ||
      !Number.isFinite(exp)
    ) {
      throw problem(401, 'signature_invalid', 'Token claims are invalid.');
    }

    if (exp + SKEW_SECONDS < now) {
      throw problem(401, 'signature_invalid', 'Token expired.');
    }

    if (typeof p.iat === 'number' && p.iat - SKEW_SECONDS > now) {
      throw problem(401, 'signature_invalid', 'Token not valid yet.');
    }

    const bound = await this.provisioning.boundTenantRef();

    if (!bound || bound.toLowerCase() !== p.tenant_ref.toLowerCase()) {
      throw problem(401, 'signature_invalid', 'Token is for another tenant.');
    }

    return p;
  }
}
