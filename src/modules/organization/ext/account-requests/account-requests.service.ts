import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
  isBranchInScope,
} from '../../../../auth/authorization/data-scope';
import type { DataScope } from '../../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../../database/database.service';
import { AccountsService } from '../../../accounting/accounts/accounts.service';
import { OrgAuditService } from '../common/org-audit.service';
import { OrgNotifyService } from '../common/org-notify.service';
import { APP, requireBranch, requireText } from '../common/org.util';
import type {
  ApproveAccountRequestDto,
  CreateAccountRequestDto,
  ListAccountRequestsQueryDto,
  RejectAccountRequestDto,
} from '../dto/org-ext.dto';
import { OrgSettingsService } from '../settings/org-settings.service';

export interface SimilarAccount {
  id: string;
  code: string;
  name: string;
}

export interface AccountRequestView {
  id: string;
  requesting_branch_id: string;
  requesting_branch_name: string;
  proposed_parent_account_id: string;
  parent_account_code: string;
  parent_account_name: string;
  proposed_name_ar: string;
  proposed_name_en: string | null;
  proposed_normal_balance: 'debit' | 'credit' | null;
  proposed_statement: 'balance_sheet' | 'income_statement' | null;
  purpose: string;
  status: string;
  requested_by: string;
  requested_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  decision_notes: string | null;
  created_account_id: string | null;
  similar_accounts?: SimilarAccount[];
}

export interface AccountRequestPage {
  data: AccountRequestView[];
  total: number;
  limit: number;
  offset: number;
}

interface ParentAccountRow {
  id: string;
  code: string;
  name: string;
  level: number;
  is_active: boolean;
  book_branch_id: string;
}

const VIEW_COLUMNS = [
  'r.id',
  'r.requesting_branch_id',
  'b.name as requesting_branch_name',
  'r.proposed_parent_account_id',
  'p.code as parent_account_code',
  'p.name as parent_account_name',
  'r.proposed_name_ar',
  'r.proposed_name_en',
  'r.proposed_normal_balance',
  'r.proposed_statement',
  'r.purpose',
  'r.status',
  'r.requested_by',
  'r.requested_at',
  'r.decided_by',
  'r.decided_at',
  'r.decision_notes',
  'r.created_account_id',
];

/*
 * FR-ORG-005 / BR-ORG-04 / BR-ORG-06 - a branch accountant asks for a
 * sub-account; the head office (or above) approves, which creates the
 * account for real through the accounting service (all its book and mode
 * rules still apply), or rejects with a mandatory reason.
 */
@Injectable()
export class AccountRequestsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: OrgAuditService,
    private readonly notify: OrgNotifyService,
    private readonly settings: OrgSettingsService,
    private readonly accounts: AccountsService,
  ) {}

  async create(
    dto: CreateAccountRequestDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<AccountRequestView> {
    assertBranchInScope(scope, dto.requesting_branch_id);

    const knex = this.databaseService.getConnection();
    const branch = await requireBranch(knex, dto.requesting_branch_id);
    const name = requireText(
      dto.proposed_name_ar,
      'ACCOUNT_NAME_REQUIRED',
      'The proposed account name is required.',
    );
    const purpose = requireText(
      dto.purpose,
      'ACCOUNT_PURPOSE_REQUIRED',
      'The purpose of the account is required.',
    );
    const parent = await this.parentOf(knex, dto.proposed_parent_account_id);

    if (!parent.is_active) {
      throw new UnprocessableEntityException({
        code: 'PARENT_ACCOUNT_INACTIVE',
        message: 'The proposed parent account is inactive.',
      });
    }

    if (parent.level !== 3) {
      throw new UnprocessableEntityException({
        code: 'ACC_PARENT_NOT_CATEGORY',
        message: 'A sub-account is requested under a level-3 category.',
        parent_level: parent.level,
      });
    }

    const id = await knex.transaction(async (trx) => {
      const [row] = await trx('org_account_requests')
        .withSchema(APP)
        .insert({
          requesting_branch_id: branch.id,
          proposed_parent_account_id: parent.id,
          proposed_name_ar: name,
          proposed_name_en: dto.proposed_name_en?.trim() || null,
          proposed_normal_balance: dto.proposed_normal_balance ?? null,
          proposed_statement: dto.proposed_statement ?? null,
          purpose,
          requested_by: actorUserId,
        })
        .returning<{ id: string }[]>('id');

      await this.audit.record(trx, {
        entity: 'account_request',
        entityId: row.id,
        eventType: 'account_request_created',
        branchId: branch.id,
        after: { name, parent_account_id: parent.id },
        actorUserId,
      });

      return row.id;
    });

    await this.notify.send({
      type: 'org.account_request.pending',
      params: { branch: branch.name, name },
      entity: { kind: 'org_account_request', id, label: name },
      actorUserId,
      permissionCodes: ['org.account_request.approve'],
      dedupeKey: `org-acc-req-${id}`,
    });

    return this.get(id, scope);
  }

  async list(
    query: ListAccountRequestsQueryDto,
    scope: DataScope,
  ): Promise<AccountRequestPage> {
    const knex = this.databaseService.getConnection();
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const base = (): Knex.QueryBuilder => {
      const builder = knex('org_account_requests as r')
        .withSchema(APP)
        .join('branches as b', 'b.id', 'r.requesting_branch_id')
        .join('acc_accounts as p', 'p.id', 'r.proposed_parent_account_id');

      applyBranchScope(builder, 'r.requesting_branch_id', scope);

      if (query.status) builder.where('r.status', query.status);

      if (query.branch_id)
        builder.where('r.requesting_branch_id', query.branch_id);

      return builder;
    };
    const totalRows = await base().count<{ count: string }[]>('r.id as count');
    const data = await base()
      .select<AccountRequestView[]>(VIEW_COLUMNS)
      .orderBy('r.requested_at', 'desc')
      .limit(limit)
      .offset(offset);

    return {
      data,
      total: Number(totalRows[0]?.count ?? 0),
      limit,
      offset,
    };
  }

  async get(id: string, scope: DataScope): Promise<AccountRequestView> {
    const knex = this.databaseService.getConnection();
    const row = await knex('org_account_requests as r')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'r.requesting_branch_id')
      .join('acc_accounts as p', 'p.id', 'r.proposed_parent_account_id')
      .select<AccountRequestView[]>(VIEW_COLUMNS)
      .where('r.id', id)
      .first();

    if (!row || !isBranchInScope(scope, row.requesting_branch_id)) {
      throw this.notFound();
    }

    return {
      ...row,
      similar_accounts: await this.similar(
        knex,
        row.proposed_parent_account_id,
        row.proposed_name_ar,
      ),
    };
  }

  async cancel(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<AccountRequestView> {
    const request = await this.get(id, scope);

    if (request.requested_by !== actorUserId) {
      throw new ConflictException({
        code: 'ACCOUNT_REQUEST_NOT_YOURS',
        message: 'Only the person who made the request can cancel it.',
      });
    }

    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      const changed = await trx('org_account_requests')
        .withSchema(APP)
        .where({ id, status: 'pending_approval' })
        .update({ status: 'cancelled', decided_at: trx.fn.now() });

      if (changed === 0) throw this.alreadyDecided();

      await this.audit.record(trx, {
        entity: 'account_request',
        entityId: id,
        eventType: 'account_request_cancelled',
        branchId: request.requesting_branch_id,
        actorUserId,
      });
    });

    return this.get(id, scope);
  }

  async approve(
    id: string,
    dto: ApproveAccountRequestDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<AccountRequestView> {
    const knex = this.databaseService.getConnection();
    const actorUserId = user.claims.sub;
    const request = await this.get(id, scope);

    if (request.status !== 'pending_approval') throw this.alreadyDecided();

    /* BR-ORG-06 - the possible duplicate is shown before the final confirm */
    const similar = request.similar_accounts ?? [];

    if (similar.length > 0 && dto.confirm_similar !== true) {
      throw new ConflictException({
        code: 'SIMILAR_ACCOUNT_EXISTS',
        message:
          'An account with the same name already exists under this parent. Send confirm_similar=true to create it anyway.',
        similar_accounts: similar,
      });
    }

    /* claim the request so two approvers cannot both create the account */
    const claimed = await knex('org_account_requests')
      .withSchema(APP)
      .where({ id, status: 'pending_approval' })
      .update({ status: 'approving' });

    if (claimed === 0) throw this.alreadyDecided();

    let accountId: string;

    try {
      const created = await this.accounts.createAccount(
        {
          parent_account_id: request.proposed_parent_account_id,
          name: request.proposed_name_ar,
          names: request.proposed_name_en
            ? { ar: request.proposed_name_ar, en: request.proposed_name_en }
            : { ar: request.proposed_name_ar },
          normal_balance: request.proposed_normal_balance ?? undefined,
          statement: request.proposed_statement ?? undefined,
        },
        user,
      );

      accountId = created.id;
    } catch (error) {
      await knex('org_account_requests')
        .withSchema(APP)
        .where({ id, status: 'approving' })
        .update({ status: 'pending_approval' });

      throw error;
    }

    await knex.transaction(async (trx) => {
      await trx('org_account_requests')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'approved',
          decided_by: actorUserId,
          decided_at: trx.fn.now(),
          decision_notes: dto.notes?.trim() || null,
          created_account_id: accountId,
        });

      await this.audit.record(trx, {
        entity: 'account_request',
        entityId: id,
        eventType: 'account_request_approved',
        branchId: request.requesting_branch_id,
        after: { created_account_id: accountId },
        actorUserId,
      });
    });

    await this.notify.send({
      type: 'org.account_request.decided',
      params: { name: request.proposed_name_ar, decision: 'approved' },
      entity: {
        kind: 'org_account_request',
        id,
        label: request.proposed_name_ar,
      },
      actorUserId,
      userIds: [request.requested_by],
    });

    return this.get(id, scope);
  }

  async reject(
    id: string,
    dto: RejectAccountRequestDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<AccountRequestView> {
    const reason = requireText(
      dto.reason,
      'REJECTION_REASON_REQUIRED',
      'A reason is required to reject the request.',
    );
    const request = await this.get(id, scope);
    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      const changed = await trx('org_account_requests')
        .withSchema(APP)
        .where({ id, status: 'pending_approval' })
        .update({
          status: 'rejected',
          decided_by: actorUserId,
          decided_at: trx.fn.now(),
          decision_notes: reason,
        });

      if (changed === 0) throw this.alreadyDecided();

      await this.audit.record(trx, {
        entity: 'account_request',
        entityId: id,
        eventType: 'account_request_rejected',
        branchId: request.requesting_branch_id,
        reason,
        actorUserId,
      });
    });

    await this.notify.send({
      type: 'org.account_request.decided',
      params: { name: request.proposed_name_ar, decision: 'rejected' },
      entity: {
        kind: 'org_account_request',
        id,
        label: request.proposed_name_ar,
      },
      actorUserId,
      userIds: [request.requested_by],
    });

    return this.get(id, scope);
  }

  /*
   * Daily job: a request nobody decided within the SLA reminds the group
   * finance manager once (FR-ORG-005 last criterion).
   */
  async escalateOverdue(): Promise<number> {
    const knex = this.databaseService.getConnection();
    const settings = await this.settings.get();
    const rows = await knex('org_account_requests')
      .withSchema(APP)
      .select<{ id: string; proposed_name_ar: string }[]>(
        'id',
        'proposed_name_ar',
      )
      .where({ status: 'pending_approval' })
      .whereNull('reminder_sent_at')
      .whereRaw(`requested_at < now() - (? || ' hours')::interval`, [
        String(settings.account_request_sla_hours),
      ]);

    for (const row of rows) {
      await knex('org_account_requests')
        .withSchema(APP)
        .where({ id: row.id })
        .update({ reminder_sent_at: knex.fn.now() });

      await this.notify.send({
        type: 'org.account_request.escalated',
        params: { name: row.proposed_name_ar },
        entity: {
          kind: 'org_account_request',
          id: row.id,
          label: row.proposed_name_ar,
        },
        permissionCodes: ['org.account_request.escalate'],
        dedupeKey: `org-acc-req-esc-${row.id}`,
      });
    }

    return rows.length;
  }

  private async parentOf(db: Knex, id: string): Promise<ParentAccountRow> {
    const parent = await db('acc_accounts')
      .withSchema(APP)
      .select<ParentAccountRow[]>(
        'id',
        'code',
        'name',
        'level',
        'is_active',
        'book_branch_id',
      )
      .where({ id })
      .first();

    if (!parent) {
      throw new UnprocessableEntityException({
        code: 'PARENT_ACCOUNT_NOT_FOUND',
        message: 'The proposed parent account does not exist.',
      });
    }

    return parent;
  }

  private async similar(
    db: Knex,
    parentId: string,
    name: string,
  ): Promise<SimilarAccount[]> {
    const rows = await db('acc_accounts')
      .withSchema(APP)
      .select<SimilarAccount[]>('id', 'code', 'name')
      .where({ parent_account_id: parentId })
      .whereRaw('lower(btrim(name)) = lower(btrim(?))', [name]);

    return rows;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'ACCOUNT_REQUEST_NOT_FOUND',
      message: 'Account request was not found.',
    });
  }

  private alreadyDecided(): ConflictException {
    return new ConflictException({
      code: 'ACCOUNT_REQUEST_ALREADY_DECIDED',
      message: 'This request was already decided.',
    });
  }
}
