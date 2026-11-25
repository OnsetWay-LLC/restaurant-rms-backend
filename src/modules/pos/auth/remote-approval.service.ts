import { createHash, randomInt } from 'node:crypto';

import {
  ForbiddenException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { AuthorizationContextService } from '../../../auth/authorization/authorization-context.service';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';

import type { IssueRemoteCodeDto } from './dto/remote-approval.dto';

const APP = 'app';
const DEFAULT_MINUTES = 5;

function hashCode(code: string): string {
  return createHash('sha256').update(`pos-remote:${code}`).digest('hex');
}

/*
 * B16 — remote manager approval. A manager who is away from the till
 * issues a code for one permission in one branch; the cashier types it where
 * a manager PIN is asked. The code works once and expires (5 minutes by
 * default, 30 at most).
 *
 * SECURITY (for the security review): the code is 8 digits, stored only as
 * a hash, single-use, branch- and permission-bound. Wrong codes count as
 * failed approval attempts on the terminal (the same 5-failure lock-out as
 * PINs).
 */
@Injectable()
export class RemoteApprovalService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly authorization: AuthorizationContextService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async issue(
    dto: IssueRemoteCodeDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);

    /* the issuer can only hand out what they can approve themselves */
    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        dto.permission,
        dto.branch_id,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message:
          'You cannot approve this operation, so you cannot issue a code for it.',
      });
    }

    const minutes = dto.minutes ?? DEFAULT_MINUTES;
    const code = String(randomInt(10000000, 100000000));
    const expires = new Date(Date.now() + minutes * 60 * 1000);

    await this.db()('pos_remote_approval_codes')
      .withSchema(APP)
      .insert({
        branch_id: dto.branch_id,
        permission: dto.permission,
        code_hash: hashCode(code),
        issued_by: user.claims.sub,
        note: dto.note ?? null,
        expires_at: expires,
      });

    return {
      code,
      permission: dto.permission,
      branch_id: dto.branch_id,
      expires_at: expires.toISOString(),
    };
  }

  /* used by the PIN approval: returns the issuer when the code is valid */
  async consume(
    branchId: string,
    code: string,
    permission: string,
  ): Promise<{ id: string; full_name: string } | null> {
    if (!/^\d{8}$/.test(code)) return null;

    const result = await this.db().raw<{ rows: { issued_by: string }[] }>(
      `UPDATE ${APP}.pos_remote_approval_codes
          SET used_at = now()
        WHERE id = (
          SELECT id FROM ${APP}.pos_remote_approval_codes
           WHERE code_hash = ? AND branch_id = ? AND permission = ?
             AND used_at IS NULL AND expires_at > now()
           ORDER BY created_at DESC
           LIMIT 1
           FOR UPDATE SKIP LOCKED)
        RETURNING issued_by`,
      [hashCode(code), branchId, permission],
    );
    const issuerId = result.rows[0]?.issued_by;

    if (!issuerId) return null;

    /* the issuer must still be allowed to approve */
    const context = await this.authorization.getContext(issuerId);

    if (!hasPermissionForBranch(context.assignments, permission, branchId)) {
      return null;
    }

    const issuer = await this.db()('sec_users')
      .withSchema(APP)
      .where({ id: issuerId })
      .select<{ id: string; full_name: string }[]>('id', 'full_name')
      .first();

    return issuer ?? null;
  }

  validatePermission(permission: string): void {
    if (!/^[a-z0-9_.-]{3,100}$/.test(permission)) {
      throw new UnprocessableEntityException({
        code: 'POS_PERMISSION_INVALID',
        message: 'Permission code is not valid.',
      });
    }
  }
}
