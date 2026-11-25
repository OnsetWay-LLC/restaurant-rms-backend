import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import type { ApprovalLevelRow } from '../approvals/approvals.types';

import type { UpdateTrfSettingsDto } from './dto/trf-wave.dto';
import type { Transfer } from './transfers.types';
import type { TrfSettings } from './trf-wave.types';

const APP_SCHEMA = 'app';

type Db = Knex | Knex.Transaction;

/*
 * FR-TRF-005 — the mandatory level for a transfer between two branches:
 * the manager of the SOURCE (parent) branch. Built from the roles
 * snapshotted on the transfer at submit time. Without a branch on the
 * source (the restaurant-level warehouse) the general manager signs.
 */
export function parentApprovalLevels(
  transfer: Pick<Transfer, 'parent_approval_roles' | 'source_branch_id'>,
): ApprovalLevelRow[] | undefined {
  const roles = transfer.parent_approval_roles;

  if (!roles || roles.length === 0) {
    return undefined;
  }

  return [
    {
      id: 'extra:parent_branch',
      policy_id: '',
      level_no: 0,
      name: 'Parent branch approval',
      role_codes: transfer.source_branch_id
        ? roles
        : [...new Set([...roles, 'GENERAL_MANAGER', 'OWNER'])],
      user_ids: [],
      scope_branch_id: transfer.source_branch_id,
    },
  ];
}

/*
 * FR-TRF-004 / 005 / 016 — settings of the approval rules and of the
 * escalation job (single row), and the snapshot a transfer takes when it
 * is submitted.
 */
@Injectable()
export class TrfSettingsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  async get(db?: Db): Promise<TrfSettings> {
    const row = await (db ?? this.knex)<TrfSettings>('trf_settings')
      .withSchema(APP_SCHEMA)
      .where({ id: 1 })
      .first();

    if (!row) {
      throw new UnprocessableEntityException({
        code: 'TRF_SETTINGS_MISSING',
        message: 'Transfer settings row is missing. Run the migrations.',
      });
    }

    return row;
  }

  async update(
    dto: UpdateTrfSettingsDto,
    actorUserId: string,
  ): Promise<TrfSettings> {
    const current = await this.get();
    const remind =
      dto.approval_remind_after_hours ?? current.approval_remind_after_hours;
    const escalate =
      dto.approval_escalate_after_hours ??
      current.approval_escalate_after_hours;
    const varianceFirst =
      dto.variance_escalate_after_hours ??
      current.variance_escalate_after_hours;
    const varianceSecond =
      dto.variance_escalate_2_after_hours ??
      current.variance_escalate_2_after_hours;

    if (escalate < remind) {
      throw new UnprocessableEntityException({
        code: 'ESCALATION_HOURS_INVALID',
        message:
          'approval_escalate_after_hours cannot be lower than approval_remind_after_hours.',
      });
    }

    if (varianceSecond < varianceFirst) {
      throw new UnprocessableEntityException({
        code: 'ESCALATION_HOURS_INVALID',
        message:
          'variance_escalate_2_after_hours cannot be lower than variance_escalate_after_hours.',
      });
    }

    if (dto.parent_approval_role_codes) {
      const roles = await this.knex('sec_roles')
        .withSchema(APP_SCHEMA)
        .select<{ code: string }[]>('code')
        .whereIn('code', dto.parent_approval_role_codes)
        .andWhere({ is_active: true });
      const known = new Set(roles.map((row) => row.code));
      const unknown = dto.parent_approval_role_codes.filter(
        (code) => !known.has(code),
      );

      if (unknown.length > 0 || dto.parent_approval_role_codes.length === 0) {
        throw new UnprocessableEntityException({
          code: 'UNKNOWN_ROLE',
          message: 'Some roles do not exist or are inactive.',
          roles: unknown,
        });
      }
    }

    await this.knex('trf_settings')
      .withSchema(APP_SCHEMA)
      .where({ id: 1 })
      .update({
        ...this.definedOnly(dto),
        updated_at: new Date(),
        updated_by: actorUserId,
      });

    return this.get();
  }

  /*
   * FR-TRF-004 / 005 — called by submit, inside its transaction: the
   * estimated value (requested qty × the item's weighted-average cost)
   * and, for a transfer between two branches while the rule is on, the
   * roles of the mandatory parent-branch level. A later change of the
   * limits never touches a request that is already waiting.
   */
  async snapshotForApproval(
    trx: Knex.Transaction,
    transfer: Transfer,
  ): Promise<Transfer> {
    const result: { rows: { value: string }[] } = await trx.raw(
      `
      SELECT COALESCE(SUM(l.requested_qty * COALESCE(i.moving_avg_cost, 0)), 0)::text AS value
      FROM ${APP_SCHEMA}.trf_transfer_lines l
      JOIN ${APP_SCHEMA}.inv_items i ON i.id = l.item_id
      WHERE l.transfer_id = ?
      `,
      [transfer.id],
    );

    const settings = await this.get(trx);
    const crossBranch =
      transfer.source_branch_id !== transfer.destination_branch_id;
    const roles =
      settings.require_parent_approval && crossBranch
        ? settings.parent_approval_role_codes
        : null;
    const value = Number(result.rows[0]?.value ?? 0).toFixed(4);

    await trx('trf_transfers')
      .withSchema(APP_SCHEMA)
      .where({ id: transfer.id })
      .update({ estimated_value: value, parent_approval_roles: roles });

    return {
      ...transfer,
      estimated_value: value,
      parent_approval_roles: roles,
    };
  }

  /*
   * ApprovalsService inbox: value and extra levels of a pending transfer.
   */
  async extrasOf(
    db: Db,
    transferId: string,
  ): Promise<{ amount: string | null; extraLevels?: ApprovalLevelRow[] }> {
    const row = await db('trf_transfers')
      .withSchema(APP_SCHEMA)
      .where({ id: transferId })
      .first<
        | Pick<
            Transfer,
            'estimated_value' | 'parent_approval_roles' | 'source_branch_id'
          >
        | undefined
      >('estimated_value', 'parent_approval_roles', 'source_branch_id');

    if (!row) {
      return { amount: null };
    }

    return {
      amount: row.estimated_value ?? null,
      extraLevels: parentApprovalLevels(row),
    };
  }

  private definedOnly(dto: UpdateTrfSettingsDto): Record<string, unknown> {
    const out: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(dto)) {
      if (value !== undefined) {
        out[key] = value;
      }
    }

    return out;
  }
}
