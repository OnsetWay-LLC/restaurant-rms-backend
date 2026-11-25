import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { createHash, randomBytes } from 'node:crypto';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  CreateTerminalDto,
  ListTerminalsQueryDto,
  RevokeTerminalDto,
} from './dto/terminal.dto';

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

/*
 * POS-0 — the registry of POS terminals. A terminal gets a secret device
 * token once, at registration; the PIN sign-in (FR-POS-021) must present
 * it. A lost or stolen terminal is revoked and can no longer sign anyone in.
 */
@Injectable()
export class TerminalsService {
  constructor(private readonly databaseService: DatabaseService) {}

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

    /* the token is returned once and never stored in clear */
    return { ...created, device_token: token };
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

    return { ...updated, device_token: token };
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
