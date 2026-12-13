import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Knex } from 'knex';

import { createHash, randomBytes, randomInt } from 'node:crypto';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import { audit } from '../sessions/ses-common';

import type {
  CreateTerminalDto,
  ListTerminalsQueryDto,
  PairingCodeDto,
  RenameTerminalDto,
  RevokeTerminalDto,
} from './dto/terminal.dto';
import {
  decryptToken,
  encryptToken,
  keyFromBase64,
} from './terminal-token-crypto';

const APP = 'app';

export interface TerminalRow {
  id: string;
  branch_id: string;
  terminal_code: string;
  name: string;
  status: string;
  token_rotated_at: Date | null;
  last_seen_at: Date | null;
  last_ip: string | null;
  revoked_at: Date | null;
  revoked_reason: string | null;
  registered_by: string | null;
  created_at: Date;
  /* Q1 */
  kind: string;
  card_device_ref: string | null;
}

interface TerminalAuthRow extends TerminalRow {
  token_hash: string;
}

const PUBLIC_COLUMNS = [
  'id',
  'branch_id',
  'terminal_code',
  'name',
  'status',
  'token_rotated_at',
  'last_seen_at',
  'last_ip',
  'revoked_at',
  'revoked_reason',
  'registered_by',
  'created_at',
  'kind',
  'card_device_ref',
];

export function hashDeviceToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function hashPairingCode(code: string): string {
  return createHash('sha256').update(`pair:${code}`).digest('hex');
}

const PAIR_TTL_SECONDS = 600;
const PAIR_MAX_WRONG = 10;
const PAIR_WINDOW_SECONDS = 600;

/*
 * POS-0 — the registry of POS terminals. A terminal gets a secret device
 * token once, at registration; the PIN sign-in (FR-POS-021) must present
 * it. A lost or stolen terminal is revoked and can no longer sign anyone in.
 */
@Injectable()
export class TerminalsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly config: ConfigService,
  ) {}

  private tokenKey(): Buffer {
    return keyFromBase64(
      this.config.getOrThrow<string>('MFA_ENCRYPTION_KEY_BASE64'),
    );
  }

  /* C15: a kiosk keeps its token encrypted so the owner can copy the link again */
  private async storeKioskToken(
    db: Knex | Knex.Transaction,
    id: string,
    kind: string,
    token: string,
  ): Promise<void> {
    await db('pos_terminals')
      .withSchema(APP)
      .where({ id })
      .update(
        kind === 'kiosk'
          ? {
              kiosk_token_enc: encryptToken(this.tokenKey(), token),
              kiosk_token_stored_at: new Date(),
            }
          : { kiosk_token_enc: null, kiosk_token_stored_at: null },
      );
  }

  /* C21 */
  async branchName(branchId: string): Promise<string | null> {
    const row = await this.db()('branches')
      .withSchema(APP)
      .where({ id: branchId })
      .select<{ name: string }[]>('name')
      .first();

    return row?.name ?? null;
  }

  async defaultLocale(): Promise<string> {
    const row = await this.db()('restaurant_profile')
      .withSchema(APP)
      .select<{ default_locale: string }[]>('default_locale')
      .first();

    return row?.default_locale ?? 'ar';
  }

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async list(query: ListTerminalsQueryDto, scope: DataScope) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;

    const build = () => {
      const q = this.db()('pos_terminals as t')
        .withSchema(APP)
        .join('branches as b', 'b.id', 't.branch_id');

      if (query.branch_id) q.where('t.branch_id', query.branch_id);
      if (query.status) q.where('t.status', query.status);
      applyBranchScope(q, 't.branch_id', scope);

      return q;
    };

    const [items, count] = await Promise.all([
      build()
        .select(...PUBLIC_COLUMNS.map((c) => `t.${c}`), 'b.name as branch_name')
        .orderBy([
          { column: 't.branch_id', order: 'asc' },
          { column: 't.terminal_code', order: 'asc' },
        ])
        .limit(limit)
        .offset((page - 1) * limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return { items, total: Number(count?.count ?? 0), page, limit };
  }

  async get(id: string, scope: DataScope): Promise<TerminalRow> {
    const row = await this.requireTerminal(id);
    assertBranchInScope(scope, row.branch_id);
    return row;
  }

  async create(dto: CreateTerminalDto, user: AuthenticatedUserContext) {
    const branch = await this.db()<{ id: string }>('branches')
      .withSchema(APP)
      .select('id')
      .where({ id: dto.branch_id })
      .first();

    if (!branch) {
      throw new UnprocessableEntityException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    const token = randomBytes(32).toString('base64url');

    const created = await this.db().transaction(async (trx) => {
      /* serialize the numbering of one branch's terminals */
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
        `pos_terminals:${dto.branch_id}`,
      ]);

      let code = dto.terminal_code?.trim();

      if (!code) {
        const count = await trx('pos_terminals')
          .withSchema(APP)
          .where({ branch_id: dto.branch_id })
          .count<{ count: string }[]>({ count: '*' })
          .first();
        code = `T-${String(Number(count?.count ?? 0) + 1).padStart(2, '0')}`;
      }

      const exists = await trx('pos_terminals')
        .withSchema(APP)
        .where({ branch_id: dto.branch_id })
        .whereRaw('lower(terminal_code) = ?', [code.toLowerCase()])
        .select<{ id: string }[]>('id')
        .first();

      if (exists) {
        throw new ConflictException({
          code: 'POS_TERMINAL_CODE_EXISTS',
          message: 'This branch already has a terminal with this code.',
        });
      }

      const [row] = await trx('pos_terminals')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id,
          terminal_code: code,
          name: dto.name.trim(),
          token_hash: hashDeviceToken(token),
          registered_by: user.claims.sub,
          kind: dto.kind ?? 'pos',
        })
        .returning<TerminalRow[]>(PUBLIC_COLUMNS);

      return row;
    });

    /* the token is returned once; a kiosk also keeps it encrypted (C15) */
    await this.storeKioskToken(this.db(), created.id, created.kind, token);

    return {
      ...created,
      branch_name: await this.branchName(created.branch_id),
      device_token: token,
    };
  }

  async rotateToken(id: string, scope: DataScope) {
    const row = await this.requireTerminal(id);
    assertBranchInScope(scope, row.branch_id);

    if (row.status !== 'active') {
      throw new ConflictException({
        code: 'POS_TERMINAL_REVOKED',
        message: 'A revoked terminal cannot get a new token.',
      });
    }

    const token = randomBytes(32).toString('base64url');

    const [updated] = await this.db()('pos_terminals')
      .withSchema(APP)
      .where({ id })
      .update({
        token_hash: hashDeviceToken(token),
        token_rotated_at: this.db().fn.now(),
        updated_at: this.db().fn.now(),
      })
      .returning<TerminalRow[]>(PUBLIC_COLUMNS);

    await this.storeKioskToken(this.db(), id, updated.kind, token);

    return {
      ...updated,
      branch_name: await this.branchName(updated.branch_id),
      device_token: token,
    };
  }

  async revoke(
    id: string,
    dto: RevokeTerminalDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<TerminalRow> {
    const row = await this.requireTerminal(id);
    assertBranchInScope(scope, row.branch_id);

    if (row.status === 'revoked') {
      throw new ConflictException({
        code: 'POS_TERMINAL_REVOKED',
        message: 'The terminal is already revoked.',
      });
    }

    return this.db().transaction(async (trx) => {
      const [updated] = await trx('pos_terminals')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'revoked',
          revoked_at: trx.fn.now(),
          revoked_by: user.claims.sub,
          revoked_reason: dto.reason.trim(),
          updated_at: trx.fn.now(),
        })
        .returning<TerminalRow[]>(PUBLIC_COLUMNS);

      /* a lost terminal must not keep its signed-in sessions alive */
      await trx('sec_sessions')
        .withSchema(APP)
        .where({ device_id: id })
        .whereNull('revoked_at')
        .update({
          revoked_at: trx.fn.now(),
          revoked_by: user.claims.sub,
        });

      return updated;
    });
  }

  /*
   * Used by the PIN sign-in: the terminal behind a device token, active
   * only. The answer is the same for an unknown and a revoked token.
   */
  async authenticate(
    deviceToken: string | undefined,
    db?: Knex | Knex.Transaction,
  ): Promise<TerminalRow> {
    const invalid = () =>
      new UnauthorizedException({
        code: 'INVALID_DEVICE_TOKEN',
        message: 'This device is not registered or was revoked.',
      });

    if (!deviceToken) {
      throw invalid();
    }

    const connection = db ?? this.db();

    const row = await connection('pos_terminals')
      .withSchema(APP)
      .where({ token_hash: hashDeviceToken(deviceToken), status: 'active' })
      .select<TerminalAuthRow[]>([...PUBLIC_COLUMNS, 'token_hash'])
      .first();

    /* Q1: a kiosk device has no PIN sign-in (it uses authenticateKiosk) */
    if (!row || row.kind === 'kiosk') {
      throw invalid();
    }

    return row;
  }

  /* Q1: the kiosk behind a device token (active, kind = kiosk); same answer for unknown / revoked / not a kiosk */
  async authenticateKiosk(
    deviceToken: string | undefined,
  ): Promise<TerminalRow> {
    const invalid = () =>
      new UnauthorizedException({
        code: 'KIOSK_DEVICE_INVALID',
        message: 'This kiosk is not registered or was revoked.',
      });

    if (!deviceToken) {
      throw invalid();
    }

    const row = await this.db()('pos_terminals')
      .withSchema(APP)
      .where({
        token_hash: hashDeviceToken(deviceToken),
        status: 'active',
        kind: 'kiosk',
      })
      .select<TerminalRow[]>(PUBLIC_COLUMNS)
      .first();

    if (!row) {
      throw invalid();
    }

    return row;
  }

  /* C16 */
  async rename(
    id: string,
    dto: RenameTerminalDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const row = await this.requireTerminal(id);
    assertBranchInScope(scope, row.branch_id);

    if (row.status !== 'active') {
      throw new ConflictException({
        code: 'POS_TERMINAL_REVOKED',
        message: 'A revoked terminal cannot be renamed.',
      });
    }

    const name = dto.name.trim();

    if (name.length === 0) {
      throw new UnprocessableEntityException({
        code: 'VALIDATION_FAILED',
        message: 'name is required.',
      });
    }

    return this.db().transaction(async (trx) => {
      const [updated] = await trx('pos_terminals')
        .withSchema(APP)
        .where({ id })
        .update({ name, updated_at: trx.fn.now() })
        .returning<{ id: string; name: string; updated_at: Date }[]>([
          'id',
          'name',
          'updated_at',
        ]);

      await audit(trx, {
        branchId: row.branch_id,
        entityType: 'terminal',
        entityId: id,
        eventType: 'pos.terminal.renamed',
        details: { from: row.name, to: name },
        actorUserId: user.claims.sub,
      });

      return updated;
    });
  }

  /* C15: the stored kiosk link again; every read is audited */
  async kioskPairLink(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null,
  ) {
    const row = await this.db()('pos_terminals')
      .withSchema(APP)
      .where({ id })
      .select<
        {
          id: string;
          branch_id: string;
          kind: string;
          status: string;
          kiosk_token_enc: string | null;
          kiosk_token_stored_at: Date | null;
        }[]
      >(
        'id',
        'branch_id',
        'kind',
        'status',
        'kiosk_token_enc',
        'kiosk_token_stored_at',
      )
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'POS_TERMINAL_NOT_FOUND',
        message: 'Terminal was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    if (
      row.kind !== 'kiosk' ||
      row.status !== 'active' ||
      !row.kiosk_token_enc
    ) {
      throw new NotFoundException({
        code: 'KIOSK_LINK_NOT_STORED',
        message:
          'The link of this kiosk is not stored. Create a new link once.',
      });
    }

    let token: string;

    try {
      token = decryptToken(this.tokenKey(), row.kiosk_token_enc);
    } catch {
      throw new NotFoundException({
        code: 'KIOSK_LINK_NOT_STORED',
        message:
          'The link of this kiosk is not stored. Create a new link once.',
      });
    }

    await audit(this.db(), {
      branchId: row.branch_id,
      entityType: 'terminal',
      entityId: id,
      eventType: 'kiosk.link.viewed',
      actorUserId: user.claims.sub,
      ipAddress: ip,
    });

    return {
      terminal_id: id,
      device_token: token,
      created_at: row.kiosk_token_stored_at,
    };
  }

  /* C20 (1): the manager asks for a 6-digit code, valid 10 minutes, one use */
  async createPairingCode(
    id: string,
    dto: PairingCodeDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    origin: string | undefined,
  ) {
    const row = await this.requireTerminal(id);
    assertBranchInScope(scope, row.branch_id);

    if (row.status !== 'active') {
      throw new ConflictException({
        code: 'POS_TERMINAL_REVOKED',
        message: 'A revoked terminal cannot be paired.',
      });
    }

    const locale = dto.locale ?? (await this.defaultLocale());
    const expiresAt = new Date(Date.now() + PAIR_TTL_SECONDS * 1000);

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');

      try {
        await this.db().transaction(async (trx) => {
          await trx('pos_pairing_codes')
            .withSchema(APP)
            .where('expires_at', '<', trx.fn.now())
            .orWhere({ terminal_id: id })
            .delete();
          await trx('pos_pairing_codes')
            .withSchema(APP)
            .insert({
              terminal_id: id,
              code_hash: hashPairingCode(code),
              locale,
              expires_at: expiresAt,
              created_by: user.claims.sub,
            });
          await audit(trx, {
            branchId: row.branch_id,
            entityType: 'terminal',
            entityId: id,
            eventType: 'pos.terminal.pairing_code_created',
            actorUserId: user.claims.sub,
          });
        });

        const base = (
          this.config.get<string>('POS_PUBLIC_URL') ??
          origin ??
          ''
        ).replace(/\/+$/, '');

        return {
          code,
          expires_at: expiresAt.toISOString(),
          ttl_seconds: PAIR_TTL_SECONDS,
          pos_url: base ? `${base}/apps/pos/` : null,
          terminal: {
            id: row.id,
            name: row.name,
            branch_id: row.branch_id,
            branch_name: await this.branchName(row.branch_id),
          },
        };
      } catch (error) {
        const e = error as { code?: string };

        if (e.code !== '23505') throw error;
      }
    }

    throw new ConflictException({
      code: 'PAIRING_CODE_BUSY',
      message: 'Please retry.',
    });
  }

  /* C20 (2): public; the device sends the code and gets its device token */
  async pair(rawCode: string, ip: string | null) {
    const code = rawCode.replace(/\s+/g, '');

    if (!/^[0-9]{6}$/.test(code)) {
      throw new UnprocessableEntityException({
        code: 'VALIDATION_FAILED',
        message: 'The code is 6 digits.',
      });
    }

    const who = ip ?? 'unknown';
    const wrong = await this.db()('pos_pairing_attempts')
      .withSchema(APP)
      .where({ ip: who })
      .whereRaw(`attempted_at > now() - make_interval(secs => ?)`, [
        PAIR_WINDOW_SECONDS,
      ])
      .select<{ attempted_at: Date }[]>('attempted_at')
      .orderBy('attempted_at', 'asc');

    if (wrong.length >= PAIR_MAX_WRONG) {
      const retry = Math.max(
        1,
        Math.ceil(
          (new Date(wrong[0].attempted_at).getTime() +
            PAIR_WINDOW_SECONDS * 1000 -
            Date.now()) /
            1000,
        ),
      );

      throw new HttpException(
        {
          code: 'PAIRING_TOO_MANY_ATTEMPTS',
          message: 'Too many wrong codes. Try again later.',
          retry_after_seconds: retry,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const token = randomBytes(32).toString('base64url');

    const result = await this.db().transaction(async (trx) => {
      /* the delete is the "one use": two devices cannot take the same code */
      const [taken] = await trx('pos_pairing_codes')
        .withSchema(APP)
        .where({ code_hash: hashPairingCode(code) })
        .delete()
        .returning<{ terminal_id: string; locale: string; expires_at: Date }[]>(
          ['terminal_id', 'locale', 'expires_at'],
        );

      if (!taken) return { error: 'invalid' as const };

      if (new Date(taken.expires_at).getTime() < Date.now()) {
        return { error: 'expired' as const };
      }

      const terminal = await trx('pos_terminals')
        .withSchema(APP)
        .where({ id: taken.terminal_id })
        .forUpdate()
        .select<TerminalRow[]>(PUBLIC_COLUMNS)
        .first();

      if (!terminal || terminal.status !== 'active') {
        return { error: 'invalid' as const };
      }

      /* the new device key replaces the old one: the old device stops now */
      await trx('pos_terminals')
        .withSchema(APP)
        .where({ id: terminal.id })
        .update({
          token_hash: hashDeviceToken(token),
          token_rotated_at: trx.fn.now(),
          updated_at: trx.fn.now(),
        });
      await this.storeKioskToken(trx, terminal.id, terminal.kind, token);
      await audit(trx, {
        branchId: terminal.branch_id,
        entityType: 'terminal',
        entityId: terminal.id,
        eventType: 'pos.terminal.paired',
        actorUserId: null,
        ipAddress: ip,
      });

      return { terminal, locale: taken.locale };
    });

    if ('error' in result) {
      if (result.error === 'expired') {
        throw new HttpException(
          {
            code: 'PAIRING_CODE_EXPIRED',
            message: 'The code expired. Ask for a new one.',
          },
          HttpStatus.GONE,
        );
      }

      await this.db()('pos_pairing_attempts').withSchema(APP).insert({
        ip: who,
      });
      await this.db()('pos_pairing_attempts')
        .withSchema(APP)
        .whereRaw(`attempted_at < now() - interval '1 hour'`)
        .delete();

      throw new NotFoundException({
        code: 'PAIRING_CODE_INVALID',
        message: 'The code is not valid.',
      });
    }

    return {
      device_token: token,
      terminal: {
        id: result.terminal.id,
        name: result.terminal.name,
        branch_id: result.terminal.branch_id,
        branch_name: await this.branchName(result.terminal.branch_id),
      },
      locale: result.locale,
      paired_at: new Date().toISOString(),
    };
  }

  /* C21: a device that was set up before asks who it is */
  async me(deviceToken: string | undefined) {
    const terminal = await this.authenticate(deviceToken);

    return {
      id: terminal.id,
      name: terminal.name,
      branch_id: terminal.branch_id,
      branch_name: await this.branchName(terminal.branch_id),
      locale: await this.defaultLocale(),
    };
  }

  async touch(id: string, ip: string | null): Promise<void> {
    await this.db()('pos_terminals')
      .withSchema(APP)
      .where({ id })
      .update({ last_seen_at: this.db().fn.now(), last_ip: ip });
  }

  private async requireTerminal(id: string): Promise<TerminalRow> {
    const row = await this.db()('pos_terminals')
      .withSchema(APP)
      .where({ id })
      .select<TerminalRow[]>(PUBLIC_COLUMNS)
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'POS_TERMINAL_NOT_FOUND',
        message: 'Terminal was not found.',
      });
    }

    return row;
  }
}
