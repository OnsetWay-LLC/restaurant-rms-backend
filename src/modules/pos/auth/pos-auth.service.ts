import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import * as argon2 from 'argon2';
import type { Knex } from 'knex';

import { randomUUID } from 'node:crypto';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { AuthSessionsRepository } from '../../../auth/auth-sessions.repository';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { AuthorizationContextService } from '../../../auth/authorization/authorization-context.service';
import { TokenService } from '../../../auth/services/token.service';
import { DatabaseService } from '../../../database/database.service';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';
import { PinService } from '../common/pin.service';
import { RemoteApprovalService } from './remote-approval.service';
import { checkPinStrength } from '../common/pin.util';
import { TerminalsService } from '../terminals/terminals.service';
import type { TerminalRow } from '../terminals/terminals.service';

import type { ApproveDto, PinLoginDto } from './dto/pos-auth.dto';

const APP = 'app';

/* FR-POS-021: 5 wrong PINs lock the terminal for 5 minutes. */
const MAX_FAILURES = 5;
const LOCK_MINUTES = 5;
/* a PIN session is a shift-sized session; the screen locks much sooner. */
const PIN_SESSION_HOURS = 12;

const APPROVAL_PERMISSION_FORMAT = /^[a-z0-9_.-]{3,100}$/;

/* B16: how the approval was given */
export interface ApproverResult {
  id: string;
  full_name: string;
  approval_channel: 'pin' | 'remote';
}

interface UserRow {
  id: string;
  full_name: string;
  email: string | null;
  status: string;
  password_hash: string | null;
  default_branch_id: string | null;
}

/*
 * FR-POS-021 — sign-in on a registered POS terminal with a PIN, the
 * manager approval by PIN, and PIN management.
 *
 * SECURITY (for the security review): a PIN session is a normal session of
 * the user, bound to the terminal (sec_sessions.device_id = terminal id).
 * - It never satisfies MFA, so users whose roles require MFA cannot sign
 *   in with a PIN (PIN_NOT_ALLOWED_FOR_ROLE); they can still APPROVE by PIN
 *   (no session is created).
 * - Lock-out is per terminal (and per user when the user is named) and is
 *   independent of the password lock-out.
 */
@Injectable()
export class PosAuthService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly terminals: TerminalsService,
    private readonly pins: PinService,
    private readonly tokenService: TokenService,
    private readonly sessions: AuthSessionsRepository,
    private readonly authorization: AuthorizationContextService,
    private readonly restaurant: RestaurantService,
    private readonly remoteCodes: RemoteApprovalService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /*
   * C22: who of a branch can sign in with a PIN, and if not, why. For the
   * manager screen only; the device still answers INVALID_PIN to everyone.
   * An unverified email never blocks a PIN sign-in.
   */
  async listPins(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    const result = await this.db().raw<{
      rows: {
        id: string;
        full_name: string;
        has_pin: boolean;
        pin_changed_at: Date | null;
      }[];
    }>(
      `SELECT DISTINCT u.id, u.full_name, (u.pin_hash IS NOT NULL) AS has_pin,
              u.pin_changed_at
         FROM app.sec_users u
         JOIN app.sec_user_scope_assignments a ON a.user_id = u.id
        WHERE u.status = 'active'
          AND a.effective_from <= now()
          AND (a.effective_to IS NULL OR a.effective_to > now())
          AND (a.scope_type = 'tenant' OR a.branch_id = ?::uuid)
        ORDER BY u.full_name
        LIMIT 300`,
      [branchId],
    );
    const items: Record<string, unknown>[] = [];

    for (const row of result.rows) {
      const context = await this.authorization.getContext(row.id);
      let blocker: string | null = null;

      if (!row.has_pin) blocker = 'no_pin';
      else if (context.requires_mfa) blocker = 'mfa_role';
      else if (
        !hasPermissionForBranch(context.assignments, 'app.pos.access', branchId)
      ) {
        blocker = 'no_pos_access';
      }

      items.push({
        user_id: row.id,
        full_name: row.full_name,
        has_pin: row.has_pin,
        pin_changed_at: row.pin_changed_at,
        pin_login_ready: blocker === null,
        pin_login_blocker: blocker,
      });
    }

    return { branch_id: branchId, items };
  }

  /* ------------------------------ sign-in -------------------------- */

  async pinLogin(
    deviceToken: string | undefined,
    dto: PinLoginDto,
    ip: string | null,
  ) {
    const terminal = await this.terminals.authenticate(deviceToken);
    await this.assertNotLocked(terminal.id, dto.user_id ?? null);

    const matched = await this.findByPin(
      terminal,
      dto.pin,
      dto.user_id ?? null,
    );

    if (!matched) {
      await this.recordAttempt(
        terminal,
        dto.user_id ?? null,
        'login',
        false,
        'invalid_pin',
        ip,
      );
      throw this.invalidPin();
    }

    const context = await this.authorization.getContext(matched.id);

    if (context.requires_mfa) {
      await this.recordAttempt(
        terminal,
        matched.id,
        'login',
        false,
        'mfa_role',
        ip,
      );
      throw new ForbiddenException({
        code: 'PIN_NOT_ALLOWED_FOR_ROLE',
        message:
          'This account must sign in with a password and MFA. A PIN can only be used for approvals.',
      });
    }

    if (
      !hasPermissionForBranch(
        context.assignments,
        'app.pos.access',
        terminal.branch_id,
      )
    ) {
      await this.recordAttempt(
        terminal,
        matched.id,
        'login',
        false,
        'no_permission',
        ip,
      );
      throw this.invalidPin();
    }

    const restaurant = await this.restaurant.getProfile();
    const now = new Date();
    const sessionId = randomUUID();
    const refreshToken = this.tokenService.generateRefreshToken(sessionId);

    const branchClaim = context.allowed_branches.includes(terminal.branch_id)
      ? terminal.branch_id
      : null;

    const accessToken = await this.tokenService.generateAccessToken({
      sub: matched.id,
      sid: sessionId,
      rid: restaurant.id,
      branch_id: branchClaim,
      allowed_branches: context.allowed_branches,
      roles: context.roles,
      perm_hash: context.perm_hash,
      mfa: false,
    });

    await this.db().transaction(async (trx) => {
      await this.sessions.create(
        {
          id: sessionId,
          user_id: matched.id,
          device_id: terminal.id,
          refresh_token_hash: this.tokenService.hashRefreshToken(refreshToken),
          expires_at: new Date(now.getTime() + PIN_SESSION_HOURS * 3600 * 1000),
          ip_address: ip,
          mfa_satisfied_at: null,
        },
        trx,
      );

      await this.recordAttempt(
        terminal,
        matched.id,
        'login',
        true,
        null,
        ip,
        trx,
      );
    });

    await this.terminals.touch(terminal.id, ip);

    return {
      access_token: accessToken.token,
      refresh_token: refreshToken,
      expires_at: accessToken.expires_at.toISOString(),
      session_id: sessionId,
      terminal: {
        id: terminal.id,
        terminal_code: terminal.terminal_code,
        name: terminal.name,
        branch_id: terminal.branch_id,
        branch_name: await this.terminals.branchName(terminal.branch_id),
      },
      user: { id: matched.id, full_name: matched.full_name },
    };
  }

  /*
   * A manager types their PIN to approve one operation (discount over the
   * limit, void…). No session is created and the cashier stays signed in.
   * The POS operation that needs the approval calls the same check again
   * with the approver PIN it receives (approver_pin).
   */
  async approve(
    deviceToken: string | undefined,
    dto: ApproveDto,
    ip: string | null,
  ) {
    if (!APPROVAL_PERMISSION_FORMAT.test(dto.permission)) {
      throw new UnprocessableEntityException({
        code: 'POS_APPROVAL_PERMISSION_INVALID',
        message: 'The permission code is not valid.',
      });
    }

    const terminal = await this.terminals.authenticate(deviceToken);
    await this.assertNotLocked(terminal.id, dto.user_id ?? null);

    const approver = await this.verifyApprover(
      terminal,
      dto.pin,
      dto.permission,
      dto.user_id ?? null,
      ip,
    );

    return {
      approver_user_id: approver.id,
      approver_name: approver.full_name,
      approval_channel: approver.approval_channel,
      permission: dto.permission,
      approved_at: new Date().toISOString(),
    };
  }

  /*
   * Shared by /approve and by the POS operations that take an approver_pin.
   */
  async verifyApprover(
    terminal: TerminalRow,
    pin: string,
    permission: string,
    userId: string | null,
    ip: string | null,
  ): Promise<ApproverResult> {
    let matched = await this.findByPin(terminal, pin, userId);

    /* B16: a manager's one-time remote code works where a PIN is asked */
    if (!matched) {
      matched = await this.remoteCodes.consume(
        terminal.branch_id,
        pin,
        permission,
      );

      if (matched) {
        /* B16: marked so the order trail tells remote codes from PINs */
        return { ...matched, approval_channel: 'remote' };
      }
    }

    if (!matched) {
      await this.recordAttempt(
        terminal,
        userId,
        'approval',
        false,
        'invalid_pin',
        ip,
      );
      throw this.invalidPin();
    }

    const context = await this.authorization.getContext(matched.id);

    if (
      !hasPermissionForBranch(
        context.assignments,
        permission,
        terminal.branch_id,
      )
    ) {
      await this.recordAttempt(
        terminal,
        matched.id,
        'approval',
        false,
        'no_permission',
        ip,
      );
      throw new ForbiddenException({
        code: 'APPROVER_NOT_AUTHORIZED',
        message: 'This user cannot approve this operation.',
      });
    }

    await this.recordAttempt(terminal, matched.id, 'approval', true, null, ip);

    return {
      id: matched.id,
      full_name: matched.full_name,
      approval_channel: 'pin',
    };
  }

  /* ---------------------------- PIN management --------------------- */

  /* a manager sets the PIN of a staff member of their branch */
  async setPinForUser(
    targetUserId: string,
    pin: string,
    actor: AuthenticatedUserContext,
  ): Promise<{ user_id: string; pin_changed_at: string }> {
    const target = await this.requireUser(targetUserId);
    const branches = await this.pins.branchesOfUser(targetUserId);

    const allowed =
      targetUserId === actor.claims.sub ||
      branches.some((b) =>
        hasPermissionForBranch(
          actor.authorization.assignments,
          'pos.pin.manage',
          b,
        ),
      ) ||
      actor.authorization.has_tenant_scope;

    if (!allowed) {
      throw new ForbiddenException({
        code: 'SCOPE_OUT_OF_BOUNDS',
        message: 'This user is outside your branch scope.',
      });
    }

    return this.storePin(target.id, pin, branches);
  }

  /* a user sets their own PIN (needs the current password) */
  async setOwnPin(
    pin: string,
    password: string,
    actor: AuthenticatedUserContext,
  ): Promise<{ user_id: string; pin_changed_at: string }> {
    const user = await this.requireUser(actor.claims.sub);

    let passwordMatches = false;
    if (user.password_hash) {
      try {
        passwordMatches = await argon2.verify(user.password_hash, password);
      } catch {
        passwordMatches = false;
      }
    }

    if (!passwordMatches) {
      throw new UnauthorizedException({
        code: 'INVALID_CREDENTIALS',
        message: 'The password is not correct.',
      });
    }

    const branches = await this.pins.branchesOfUser(user.id);
    return this.storePin(user.id, pin, branches);
  }

  async clearPin(
    targetUserId: string,
    actor: AuthenticatedUserContext,
  ): Promise<void> {
    const target = await this.requireUser(targetUserId);
    const branches = await this.pins.branchesOfUser(targetUserId);

    const allowed =
      targetUserId === actor.claims.sub ||
      actor.authorization.has_tenant_scope ||
      branches.some((b) =>
        hasPermissionForBranch(
          actor.authorization.assignments,
          'pos.pin.manage',
          b,
        ),
      );

    if (!allowed) {
      throw new ForbiddenException({
        code: 'SCOPE_OUT_OF_BOUNDS',
        message: 'This user is outside your branch scope.',
      });
    }

    await this.db()('sec_users')
      .withSchema(APP)
      .where({ id: target.id })
      .update({
        pin_hash: null,
        pin_changed_at: this.db().fn.now(),
        updated_by: actor.claims.sub,
        updated_at: this.db().fn.now(),
      });
  }

  private async storePin(
    userId: string,
    pin: string,
    branches: string[],
  ): Promise<{ user_id: string; pin_changed_at: string }> {
    const problem = checkPinStrength(pin);

    if (problem) {
      throw new UnprocessableEntityException({
        code: problem === 'format' ? 'PIN_INVALID_FORMAT' : 'PIN_TOO_WEAK',
        message:
          problem === 'format'
            ? 'The PIN must be 4 to 8 digits.'
            : 'The PIN is too easy to guess (repeated digits or a sequence).',
      });
    }

    if (await this.pins.isUsedByOther(pin, userId, branches)) {
      throw new UnprocessableEntityException({
        code: 'PIN_NOT_UNIQUE_IN_BRANCH',
        message: 'Another user of the same branch already uses this PIN.',
      });
    }

    const pinHash = await this.pins.hash(pin);
    const [row] = await this.db()('sec_users')
      .withSchema(APP)
      .where({ id: userId })
      .update({
        pin_hash: pinHash,
        pin_changed_at: this.db().fn.now(),
        updated_at: this.db().fn.now(),
      })
      .returning<{ pin_changed_at: Date }[]>('pin_changed_at');

    return {
      user_id: userId,
      pin_changed_at: row.pin_changed_at.toISOString(),
    };
  }

  /* ------------------------------ helpers -------------------------- */

  private async requireUser(id: string): Promise<UserRow> {
    const row = await this.db()('sec_users')
      .withSchema(APP)
      .where({ id })
      .select<UserRow[]>(
        'id',
        'full_name',
        'email',
        'status',
        'password_hash',
        'default_branch_id',
      )
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User was not found.',
      });
    }

    return row;
  }

  private invalidPin(): UnauthorizedException {
    return new UnauthorizedException({
      code: 'INVALID_PIN',
      message: 'The PIN is not correct.',
    });
  }

  private async findByPin(
    terminal: TerminalRow,
    pin: string,
    userId: string | null,
  ): Promise<{ id: string; full_name: string } | null> {
    /* malformed input costs no hashing */
    if (!/^\d{4,8}$/.test(pin)) {
      return null;
    }

    const candidates = await this.pins.candidatesForBranch(
      terminal.branch_id,
      userId,
    );

    for (const candidate of candidates) {
      if (await this.pins.verify(candidate.pin_hash, pin)) {
        return { id: candidate.id, full_name: candidate.full_name };
      }
    }

    return null;
  }

  private async recordAttempt(
    terminal: TerminalRow,
    userId: string | null,
    purpose: 'login' | 'approval',
    success: boolean,
    failureReason: string | null,
    ip: string | null,
    db?: Knex | Knex.Transaction,
  ): Promise<void> {
    const connection = db ?? this.db();

    await connection('pos_pin_login_attempts').withSchema(APP).insert({
      terminal_id: terminal.id,
      branch_id: terminal.branch_id,
      user_id: userId,
      purpose,
      success,
      failure_reason: failureReason,
      ip_address: ip,
    });
  }

  /*
   * Locked when the last 5 attempts since the last success (within 5
   * minutes) all failed — counted per terminal, and per user when named.
   */
  private async assertNotLocked(
    terminalId: string,
    userId: string | null,
  ): Promise<void> {
    const windowStart = new Date(Date.now() - LOCK_MINUTES * 60 * 1000);

    const lock = async (column: 'terminal_id' | 'user_id', value: string) => {
      const q = this.db()('pos_pin_login_attempts')
        .withSchema(APP)
        .where(column, value);

      const lastSuccess = await q
        .clone()
        .where({ success: true })
        .where('created_at', '>', windowStart)
        .max<{ max: Date | null }[]>({ max: 'created_at' })
        .first();

      const from = lastSuccess?.max ?? windowStart;

      const failures = await q
        .clone()
        .where({ success: false })
        .where('created_at', '>', from)
        .select<{ created_at: Date }[]>('created_at')
        .orderBy('created_at', 'desc')
        .limit(MAX_FAILURES);

      if (failures.length >= MAX_FAILURES) {
        const until = new Date(
          failures[0].created_at.getTime() + LOCK_MINUTES * 60 * 1000,
        );

        if (until.getTime() > Date.now()) {
          throw new HttpException(
            {
              statusCode: HttpStatus.LOCKED,
              code: 'ACCOUNT_LOCKED',
              message: 'Too many wrong PINs. Try again later.',
              locked_until: until.toISOString(),
              retry_after_seconds: Math.ceil(
                (until.getTime() - Date.now()) / 1000,
              ),
            },
            HttpStatus.LOCKED,
          );
        }
      }
    };

    await lock('terminal_id', terminalId);

    if (userId) {
      await lock('user_id', userId);
    }
  }
}
