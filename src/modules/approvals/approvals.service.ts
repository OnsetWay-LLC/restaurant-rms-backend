import {
  ForbiddenException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { hasPermissionForBranch } from '../../auth/authorization/permission-check';

import { ApprovalsRepository } from './approvals.repository';
import type { UpsertApprovalPolicyDto } from './dto/approval-policy.dto';
import type {
  ApprovalActor,
  ApprovalDecision,
  ApprovalDecisionRow,
  ApprovalDocument,
  ApprovalDocumentType,
  ApprovalInboxRow,
  ApprovalLevelRow,
  ApprovalMatchedBy,
  ApprovalPolicy,
  ApprovalPolicyRow,
  DocumentApprovalState,
  ResolvedPolicy,
  SignResult,
} from './approvals.types';

type Db = Knex | Knex.Transaction;

/*
 * Without a policy (or after the owner switched it off while documents
 * were waiting) a document is signed by the module's own permission.
 */
export const LEGACY_APPROVE_PERMISSION: Record<ApprovalDocumentType, string> = {
  inv_voucher: 'inv.voucher.post',
  trf_transfer: 'trf.transfer_request.approve',
  inv_stock_count: 'inv.count.approve',
  pur_request: 'pur.request.approve',
  pur_order: 'pur.order.approve',
  pur_invoice: 'pur.invoice.approve',
};

export const LEGACY_REJECT_PERMISSION: Record<ApprovalDocumentType, string> = {
  inv_voucher: 'inv.voucher.post',
  trf_transfer: 'trf.transfer_request.reject',
  inv_stock_count: 'inv.count.approve',
  pur_request: 'pur.request.approve',
  pur_order: 'pur.order.approve',
  pur_invoice: 'pur.invoice.approve',
};

function toAmount(value: number | string | null | undefined): string | null {
  return value === undefined || value === null
    ? null
    : new Decimal(value).toFixed(3);
}

interface LevelMatch {
  by: ApprovalMatchedBy;
  roleCode: string | null;
}

interface SignOptions {
  /* the old rule blocked the requester (transfers); policies always do */
  forbidSelfInPermissionMode: boolean;
}

/*
 * FR-TRF-004 / 005 — a module can tell the inbox (which only knows the
 * pending rows) the value and the extra levels of one of its documents.
 */
export interface DocumentApprovalExtras {
  amount?: string | null;
  extraLevels?: ApprovalLevelRow[];
}

export type DocumentExtrasLoader = (
  db: Db,
  documentId: string,
) => Promise<DocumentApprovalExtras>;

/*
 * FR-TRF-004 — a level with a value range applies when
 * min_amount <= amount < max_amount (an open end = no limit).
 */
function levelAppliesToAmount(
  level: ApprovalLevelRow,
  amount: Decimal,
): boolean {
  if (
    level.min_amount !== undefined &&
    level.min_amount !== null &&
    amount.lt(level.min_amount)
  ) {
    return false;
  }

  if (
    level.max_amount !== undefined &&
    level.max_amount !== null &&
    amount.gte(level.max_amount)
  ) {
    return false;
  }

  return true;
}

function renumberLevels(levels: ApprovalLevelRow[]): ApprovalLevelRow[] {
  return levels.map((level, index) => ({ ...level, level_no: index + 1 }));
}

/*
 * APR — configurable approvals (owner decision 2026-10-26).
 *
 * The owner sets per document type (and per voucher type) whether
 * approval is needed and the ordered levels; each level names roles
 * and / or users. Clicking approve is the signature: the user's id,
 * name, username, email, roles, session and ip are written to
 * apr_decisions (append-only) with the level and the time. Only the
 * last level moves stock. A rejection sends the document back and
 * starts a new round.
 */
@Injectable()
export class ApprovalsService {
  private readonly extrasLoaders = new Map<
    ApprovalDocumentType,
    DocumentExtrasLoader
  >();

  constructor(private readonly repository: ApprovalsRepository) {}

  registerExtrasLoader(
    type: ApprovalDocumentType,
    loader: DocumentExtrasLoader,
  ): void {
    this.extrasLoaders.set(type, loader);
  }

  static actorFrom(user: AuthenticatedUserContext): ApprovalActor {
    return {
      userId: user.claims.sub,
      username: user.user.username,
      fullName: user.user.full_name,
      email: user.user.email,
      sessionId: user.session.id,
      deviceId: user.session.device_id,
      ipAddress: user.session.ip_address,
      assignments: user.authorization.assignments,
    };
  }

  /*
   * ---------- resolution ----------
   */

  async resolve(
    db: Db,
    type: ApprovalDocumentType,
    voucherTypeId: string | null = null,
  ): Promise<ResolvedPolicy> {
    let policy: ApprovalPolicyRow | undefined;

    if (type === 'inv_voucher' && voucherTypeId) {
      policy = await this.repository.findPolicy(db, type, voucherTypeId);
    }

    policy ??= await this.repository.findPolicy(db, type, null);

    if (!policy) {
      return { mode: 'permission', policy: null, levels: [] };
    }

    if (!policy.requires_approval) {
      return { mode: 'none', policy, levels: [] };
    }

    const levels = await this.repository.findLevels(db, [policy.id]);

    return levels.length === 0
      ? { mode: 'none', policy, levels: [] }
      : { mode: 'policy', policy, levels };
  }

  /*
   * FR-TRF-004 / 005 — the chain of ONE document: the policy levels whose
   * value range contains doc.amount, then the levels the module added
   * (doc.extraLevels). Without an amount range and without extra levels
   * this is exactly resolve().
   *
   * Levels are renumbered 1..n, so decisions (level_no = position) keep
   * working when a tier is skipped.
   */
  async resolveFor(db: Db, doc: ApprovalDocument): Promise<ResolvedPolicy> {
    const base = await this.resolve(db, doc.type, doc.voucherTypeId);
    const extras = doc.extraLevels ?? [];
    const hasAmount = doc.amount !== undefined && doc.amount !== null;

    let levels = base.levels;

    if (base.mode === 'policy' && hasAmount) {
      const amount = new Decimal(doc.amount ?? 0);

      levels = base.levels.filter((level) =>
        levelAppliesToAmount(level, amount),
      );
    }

    if (extras.length === 0) {
      if (levels.length === base.levels.length) {
        return base;
      }

      return levels.length === 0
        ? { mode: 'none', policy: base.policy, levels: [] }
        : {
            mode: 'policy',
            policy: base.policy,
            levels: renumberLevels(levels),
          };
    }

    if (base.mode === 'permission') {
      /* the module's old single-permission step stays the first level */
      levels = [
        {
          id: 'legacy',
          policy_id: '',
          level_no: 1,
          name: 'Standard approval',
          role_codes: [],
          user_ids: [],
          permission_code: LEGACY_APPROVE_PERMISSION[doc.type],
        },
      ];
    }

    return {
      mode: 'policy',
      policy: base.policy,
      levels: renumberLevels([...levels, ...extras]),
    };
  }

  /*
   * true → the document must go through submit / approve before it
   * moves stock.
   */
  async requiresApproval(
    db: Db,
    type: ApprovalDocumentType,
    voucherTypeId: string | null = null,
  ): Promise<boolean> {
    return (await this.resolve(db, type, voucherTypeId)).mode === 'policy';
  }

  /*
   * ---------- signing ----------
   */

  async sign(
    trx: Knex.Transaction,
    doc: ApprovalDocument,
    actor: ApprovalActor,
    decision: ApprovalDecision,
    reason: string | null,
    options: SignOptions,
  ): Promise<SignResult> {
    const resolved = await this.resolveFor(trx, doc);
    const round =
      (await this.repository.rejectedCount(trx, doc.type, doc.id)) + 1;
    const decisions = await this.repository.findDecisions(
      trx,
      doc.type,
      doc.id,
    );
    const signed = decisions.filter(
      (row) => row.round_no === round && row.decision === 'approved',
    );
    const isRequester = doc.requesterIds.some((id) => id === actor.userId);

    let levelNo = 1;
    let total = 1;
    let level: ApprovalLevelRow | null = null;
    let match: LevelMatch;

    if (resolved.mode === 'policy') {
      if (isRequester) {
        throw this.selfApproval();
      }

      if (signed.some((row) => row.actor_user_id === actor.userId)) {
        throw new ForbiddenException({
          statusCode: HttpStatus.FORBIDDEN,
          code: 'ALREADY_SIGNED',
          message: 'You already signed a level of this document.',
        });
      }

      total = resolved.levels.length;
      levelNo = Math.min(signed.length + 1, total);
      level = resolved.levels[levelNo - 1];

      const found = this.matchLevel(level, actor, doc.branchId);

      if (!found) {
        throw new ForbiddenException({
          statusCode: HttpStatus.FORBIDDEN,
          code: 'NOT_AN_APPROVER',
          message: 'You are not an approver of the current level.',
          level_no: levelNo,
          level_name: level.name,
          role_codes: level.role_codes,
          user_ids: level.user_ids,
        });
      }

      match = found;
    } else {
      if (options.forbidSelfInPermissionMode && isRequester) {
        throw this.selfApproval();
      }

      const permission =
        decision === 'approved'
          ? LEGACY_APPROVE_PERMISSION[doc.type]
          : LEGACY_REJECT_PERMISSION[doc.type];

      if (
        !hasPermissionForBranch(actor.assignments, permission, doc.branchId)
      ) {
        throw new ForbiddenException({
          statusCode: HttpStatus.FORBIDDEN,
          code: 'NOT_AN_APPROVER',
          message: 'You do not have the permission to sign this document.',
          required_permission: permission,
        });
      }

      match = { by: 'permission', roleCode: null };
    }

    const isFinal = decision === 'approved' && levelNo >= total;

    await this.repository.insertDecision(trx, {
      document_type: doc.type,
      document_id: doc.id,
      document_number: doc.number,
      branch_id: doc.branchId,
      round_no: round,
      level_no: levelNo,
      total_levels: total,
      level_name: level?.name ?? null,
      decision,
      is_final: isFinal,
      reason: reason?.trim() || null,
      matched_by: match.by,
      matched_role_code: match.roleCode,
      actor_user_id: actor.userId,
      actor_username: actor.username,
      actor_full_name: actor.fullName,
      actor_email: actor.email,
      actor_role_codes: [
        ...new Set(actor.assignments.map((row) => row.role_code)),
      ],
      session_id: actor.sessionId,
      device_id: actor.deviceId,
      ip_address: actor.ipAddress,
    });

    return {
      decision,
      level_no: levelNo,
      total_levels: total,
      is_final: isFinal,
      next_level:
        decision === 'approved' && !isFinal
          ? (resolved.levels[levelNo] ?? null)
          : null,
    };
  }

  /*
   * Users to notify for the level now waiting; null → the module's own
   * permission-based recipients (no policy).
   */
  async currentApprovers(
    db: Db,
    doc: ApprovalDocument,
  ): Promise<string[] | null> {
    const resolved = await this.resolveFor(db, doc);

    if (resolved.mode !== 'policy') {
      return null;
    }

    const round =
      (await this.repository.rejectedCount(db, doc.type, doc.id)) + 1;
    const decisions = await this.repository.findDecisions(db, doc.type, doc.id);
    const signed = decisions.filter(
      (row) => row.round_no === round && row.decision === 'approved',
    );
    const level =
      resolved.levels[Math.min(signed.length, resolved.levels.length - 1)];

    /* the module's own permission holders (no role / user list) */
    if (level.permission_code) {
      return null;
    }

    const users = await this.repository.approverUserIds(
      db,
      level.role_codes,
      level.user_ids,
      level.scope_branch_id ?? doc.branchId,
    );
    const exclude = new Set([
      ...doc.requesterIds.filter((id): id is string => Boolean(id)),
      ...signed.map((row) => row.actor_user_id),
    ]);

    return users.filter((id) => !exclude.has(id));
  }

  /*
   * ---------- document state (detail screens) ----------
   */

  async describe(
    db: Db,
    doc: ApprovalDocument,
    isPending: boolean,
  ): Promise<DocumentApprovalState> {
    const resolved = await this.resolveFor(db, doc);
    const history = await this.repository.findDecisions(db, doc.type, doc.id);
    const round =
      history.filter((row) => row.decision === 'rejected').length + 1;
    const signed = history.filter(
      (row) => row.round_no === round && row.decision === 'approved',
    );

    if (resolved.mode !== 'policy') {
      const signature = signed[0] ?? null;

      return {
        mode: resolved.mode,
        /* vouchers without a policy are posted directly */
        requires_approval:
          resolved.mode === 'permission' && doc.type !== 'inv_voucher',
        round_no: round,
        total_levels:
          resolved.mode === 'permission' && doc.type !== 'inv_voucher' ? 1 : 0,
        current_level: isPending && !signature ? 1 : null,
        levels: [],
        history,
      };
    }

    const userIds = [
      ...new Set(resolved.levels.flatMap((level) => level.user_ids)),
    ];
    const users = new Map(
      (await this.repository.usersByIds(userIds)).map((row) => [row.id, row]),
    );
    const current = isPending
      ? Math.min(signed.length + 1, resolved.levels.length)
      : null;

    return {
      mode: 'policy',
      requires_approval: true,
      round_no: round,
      total_levels: resolved.levels.length,
      current_level: current,
      levels: resolved.levels.map((level) => {
        const signature =
          signed.find((row) => row.level_no === level.level_no) ?? null;

        return {
          level_no: level.level_no,
          name: level.name,
          role_codes: level.role_codes,
          users: level.user_ids
            .map((id) => users.get(id))
            .filter((row): row is NonNullable<typeof row> => Boolean(row)),
          status: signature
            ? 'signed'
            : level.level_no === current
              ? 'current'
              : 'waiting',
          signature,
        };
      }),
      history,
    };
  }

  history(
    type: ApprovalDocumentType,
    id: string,
  ): Promise<ApprovalDecisionRow[]> {
    return this.repository.findDecisions(this.repository.knex, type, id);
  }

  /*
   * ---------- inbox ----------
   */

  async inbox(actor: ApprovalActor): Promise<ApprovalInboxRow[]> {
    const pending = await this.repository.pendingDocuments();
    const db = this.repository.knex;
    const cache = new Map<string, ResolvedPolicy>();
    const rows: ApprovalInboxRow[] = [];

    for (const row of pending) {
      const key = `${row.document_type}:${row.voucher_type_id ?? '-'}`;
      const loader = this.extrasLoaders.get(row.document_type);
      let resolved: ResolvedPolicy | undefined;

      if (loader) {
        /* FR-TRF-004 / 005 — the chain depends on this document */
        const extras = await loader(db, row.document_id);

        resolved = await this.resolveFor(db, {
          type: row.document_type,
          id: row.document_id,
          number: row.document_number,
          branchId: row.branch_id,
          voucherTypeId: row.voucher_type_id,
          requesterIds: [row.created_by, row.submitted_by],
          amount: extras.amount ?? null,
          extraLevels: extras.extraLevels,
        });
      } else {
        resolved = cache.get(key);

        if (!resolved) {
          resolved = await this.resolve(
            db,
            row.document_type,
            row.voucher_type_id,
          );
          cache.set(key, resolved);
        }
      }

      const requesters = [row.created_by, row.submitted_by];

      if (resolved.mode === 'policy') {
        if (requesters.includes(actor.userId)) {
          continue;
        }

        const decisions = await this.repository.findDecisions(
          db,
          row.document_type,
          row.document_id,
        );
        const round =
          decisions.filter((item) => item.decision === 'rejected').length + 1;
        const signed = decisions.filter(
          (item) => item.round_no === round && item.decision === 'approved',
        );

        if (signed.some((item) => item.actor_user_id === actor.userId)) {
          continue;
        }

        const levelNo = Math.min(signed.length + 1, resolved.levels.length);
        const level = resolved.levels[levelNo - 1];

        if (!this.matchLevel(level, actor, row.branch_id)) {
          continue;
        }

        rows.push({
          ...this.inboxBase(row),
          level_no: levelNo,
          total_levels: resolved.levels.length,
          level_name: level.name,
        });
        continue;
      }

      if (
        row.document_type === 'trf_transfer' &&
        requesters.includes(actor.userId)
      ) {
        continue;
      }

      if (
        hasPermissionForBranch(
          actor.assignments,
          LEGACY_APPROVE_PERMISSION[row.document_type],
          row.branch_id,
        )
      ) {
        rows.push({
          ...this.inboxBase(row),
          level_no: 1,
          total_levels: 1,
          level_name: null,
        });
      }
    }

    return rows;
  }

  /*
   * ---------- policies (setup) ----------
   */

  async listPolicies(
    documentType?: ApprovalDocumentType,
  ): Promise<ApprovalPolicy[]> {
    const policies = await this.repository.listPolicies(documentType);

    return this.toViews(policies);
  }

  async getPolicy(id: string): Promise<ApprovalPolicy> {
    const policy = await this.repository.findPolicyById(id);

    if (!policy) {
      throw this.policyNotFound();
    }

    const [view] = await this.toViews([policy]);

    return view;
  }

  async upsertPolicy(
    dto: UpsertApprovalPolicyDto,
    actorUserId: string,
  ): Promise<ApprovalPolicy> {
    const voucherTypeId = dto.voucher_type_id ?? null;

    if (voucherTypeId && dto.document_type !== 'inv_voucher') {
      throw new UnprocessableEntityException({
        code: 'VOUCHER_TYPE_ONLY_FOR_VOUCHERS',
        message: 'voucher_type_id is only for inv_voucher policies.',
      });
    }

    if (
      voucherTypeId &&
      !(await this.repository.voucherTypeExists(voucherTypeId))
    ) {
      throw new NotFoundException({
        code: 'VOUCHER_TYPE_NOT_FOUND',
        message: 'Voucher type not found.',
      });
    }

    const levels = dto.requires_approval
      ? (dto.levels ?? []).map((level, index) => ({
          level_no: index + 1,
          name: level.name?.trim() || null,
          role_codes: level.role_codes ?? [],
          user_ids: level.user_ids ?? [],
          min_amount: toAmount(level.min_amount),
          max_amount: toAmount(level.max_amount),
        }))
      : [];

    const badRange = levels.find(
      (level) =>
        level.min_amount !== null &&
        level.max_amount !== null &&
        new Decimal(level.min_amount).gte(level.max_amount),
    );

    if (badRange) {
      throw new UnprocessableEntityException({
        code: 'APPROVAL_LEVEL_RANGE_INVALID',
        message: 'min_amount must be lower than max_amount.',
        level_no: badRange.level_no,
      });
    }

    if (dto.requires_approval && levels.length === 0) {
      throw new UnprocessableEntityException({
        code: 'APPROVAL_LEVELS_REQUIRED',
        message: 'Add at least one approval level.',
      });
    }

    const empty = levels.find(
      (level) => level.role_codes.length + level.user_ids.length === 0,
    );

    if (empty) {
      throw new UnprocessableEntityException({
        code: 'APPROVAL_LEVEL_EMPTY',
        message: 'Each level needs at least one role or one user.',
        level_no: empty.level_no,
      });
    }

    const roleCodes = [...new Set(levels.flatMap((level) => level.role_codes))];
    const activeRoles = new Set(
      await this.repository.activeRoleCodes(roleCodes),
    );
    const unknownRoles = roleCodes.filter((code) => !activeRoles.has(code));

    if (unknownRoles.length > 0) {
      throw new UnprocessableEntityException({
        code: 'UNKNOWN_ROLE',
        message: 'Some roles do not exist or are inactive.',
        roles: unknownRoles,
      });
    }

    const userIds = [...new Set(levels.flatMap((level) => level.user_ids))];
    const activeUsers = new Set(await this.repository.activeUserIds(userIds));
    const unknownUsers = userIds.filter((id) => !activeUsers.has(id));

    if (unknownUsers.length > 0) {
      throw new UnprocessableEntityException({
        code: 'UNKNOWN_USER',
        message: 'Some users do not exist or are not active.',
        user_ids: unknownUsers,
      });
    }

    const id = await this.repository.transaction(async (trx) => {
      const existing = await this.repository.findPolicy(
        trx,
        dto.document_type,
        voucherTypeId,
      );
      let policyId: string;

      if (existing) {
        policyId = existing.id;
        await this.repository.updatePolicy(trx, existing.id, {
          requires_approval: dto.requires_approval,
          notes: dto.notes === undefined ? existing.notes : dto.notes,
          updated_at: new Date(),
          updated_by: actorUserId,
        });
      } else {
        const created = await this.repository.insertPolicy(trx, {
          document_type: dto.document_type,
          voucher_type_id: voucherTypeId,
          requires_approval: dto.requires_approval,
          notes: dto.notes ?? null,
          created_by: actorUserId,
        });
        policyId = created.id;
      }

      await this.repository.replaceLevels(trx, policyId, levels);

      return policyId;
    });

    return this.getPolicy(id);
  }

  /*
   * Back to the old behaviour for that document type (documents
   * already waiting are then signed by the module's permission).
   */
  async deletePolicy(id: string): Promise<void> {
    const deleted = await this.repository.deletePolicy(id);

    if (deleted === 0) {
      throw this.policyNotFound();
    }
  }

  /*
   * ---------- helpers ----------
   */

  private matchLevel(
    level: ApprovalLevelRow,
    actor: ApprovalActor,
    documentBranchId: string | null,
  ): LevelMatch | null {
    /* FR-TRF-005 — a module level can be tied to another branch */
    const branchId = level.scope_branch_id ?? documentBranchId;

    if (level.permission_code) {
      return hasPermissionForBranch(
        actor.assignments,
        level.permission_code,
        documentBranchId,
      )
        ? { by: 'permission', roleCode: null }
        : null;
    }

    if (level.user_ids.includes(actor.userId)) {
      return { by: 'user', roleCode: null };
    }

    const assignment = actor.assignments.find(
      (row) =>
        level.role_codes.includes(row.role_code) &&
        (row.scope_type === 'tenant' ||
          (row.scope_type === 'branch' &&
            branchId !== null &&
            row.branch_id === branchId)),
    );

    return assignment ? { by: 'role', roleCode: assignment.role_code } : null;
  }

  private inboxBase(
    row: Awaited<ReturnType<ApprovalsRepository['pendingDocuments']>>[number],
  ): Omit<ApprovalInboxRow, 'level_no' | 'total_levels' | 'level_name'> {
    return {
      document_type: row.document_type,
      document_id: row.document_id,
      document_number: row.document_number,
      branch_id: row.branch_id,
      branch_name: row.branch_name,
      voucher_type_id: row.voucher_type_id,
      created_by: row.created_by,
      created_by_name: row.created_by_name,
      submitted_by: row.submitted_by,
      submitted_by_name: row.submitted_by_name,
      submitted_at: row.submitted_at,
    };
  }

  private async toViews(
    policies: ApprovalPolicyRow[],
  ): Promise<ApprovalPolicy[]> {
    const db = this.repository.knex;
    const levels = await this.repository.findLevels(
      db,
      policies.map((policy) => policy.id),
    );
    const users = new Map(
      (
        await this.repository.usersByIds([
          ...new Set(levels.flatMap((level) => level.user_ids)),
        ])
      ).map((row) => [row.id, row]),
    );
    const types = new Map(
      (
        await this.repository.voucherTypes(
          policies
            .map((policy) => policy.voucher_type_id)
            .filter((id): id is string => Boolean(id)),
        )
      ).map((row) => [row.id, row]),
    );

    return policies.map((policy) => ({
      ...policy,
      voucher_type_code: policy.voucher_type_id
        ? (types.get(policy.voucher_type_id)?.code ?? null)
        : null,
      voucher_type_name: policy.voucher_type_id
        ? (types.get(policy.voucher_type_id)?.name ?? null)
        : null,
      levels: levels
        .filter((level) => level.policy_id === policy.id)
        .map((level) => ({
          ...level,
          users: level.user_ids
            .map((id) => users.get(id))
            .filter((row): row is NonNullable<typeof row> => Boolean(row)),
        })),
    }));
  }

  private selfApproval(): ForbiddenException {
    return new ForbiddenException({
      statusCode: HttpStatus.FORBIDDEN,
      code: 'SELF_APPROVAL_FORBIDDEN',
      message:
        'You cannot approve or reject a document you created or submitted.',
    });
  }

  private policyNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'APPROVAL_POLICY_NOT_FOUND',
      message: 'Approval policy not found.',
    });
  }
}
