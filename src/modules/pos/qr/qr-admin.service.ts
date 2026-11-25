import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';

import { APP, isUnique, newToken } from './qr.constants';
import type { TableLite, TableTokenRow } from './qr.types';

export interface SheetRow {
  table_id: string;
  table_code: string;
  seats: number;
  section_id: string;
  section_name: string;
  token: string | null;
  is_active: boolean | null;
  regenerated_count: number | null;
  generated_at: Date | null;
}

function publicBase(): string {
  return (process.env.QR_PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');
}

/* F1 / F17 - table QR tokens, the printable sheet and the section waiters. */
@Injectable()
export class QrAdminService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private assertManage(user: AuthenticatedUserContext, branchId: string): void {
    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        'pos.qr.manage',
        branchId,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot manage QR in this branch.',
      });
    }
  }

  private async table(
    tableId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<TableLite> {
    const table = await this.db()('tbl_tables')
      .withSchema(APP)
      .where({ id: tableId })
      .select<TableLite[]>(
        'id',
        'branch_id',
        'section_id',
        'code',
        'status',
        'is_active',
        'merged_into',
      )
      .first();

    if (!table) {
      throw new NotFoundException({
        code: 'TBL_TABLE_NOT_FOUND',
        message: 'Table was not found.',
      });
    }

    assertBranchInScope(scope, table.branch_id);
    this.assertManage(user, table.branch_id);

    return table;
  }

  private view(row: TableTokenRow, tableCode: string) {
    const base = publicBase();

    return {
      table_id: row.table_id,
      table_code: tableCode,
      code: tableCode,
      token: row.token,
      is_active: row.is_active,
      /* Q1: bound = the printed QR works (not unbound) */
      bound: row.is_active,
      regenerated_count: row.regenerated_count,
      generated_at: row.generated_at,
      qr_path: `/qr/t/${row.token}`,
      qr_url: base ? `${base}/qr/t/${row.token}` : null,
    };
  }

  private async findToken(tableId: string): Promise<TableTokenRow | undefined> {
    return this.db()('qr_table_tokens')
      .withSchema(APP)
      .where({ table_id: tableId })
      .select<TableTokenRow[]>('*')
      .first();
  }

  private async insertToken(
    table: TableLite,
    userId: string,
  ): Promise<TableTokenRow> {
    /* a token collision is astronomically unlikely, but retry a few times anyway */
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const [row] = await this.db()('qr_table_tokens')
          .withSchema(APP)
          .insert({
            table_id: table.id,
            branch_id: table.branch_id,
            token: newToken(),
            generated_by: userId,
          })
          .returning<TableTokenRow[]>('*');

        return row;
      } catch (error) {
        if (!isUnique(error)) throw error;

        const raced = await this.findToken(table.id);

        if (raced) return raced;
      }
    }

    throw new UnprocessableEntityException({
      code: 'QR_TOKEN_FAILED',
      message: 'Could not create a unique token. Try again.',
    });
  }

  /* generate the permanent token of a table (idempotent) */
  async generate(
    tableId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const table = await this.table(tableId, user, scope);
    const row =
      (await this.findToken(tableId)) ??
      (await this.insertToken(table, user.claims.sub));

    return this.view(row, table.code);
  }

  /* a new token: the printed QR of the table must be replaced */
  async regenerate(
    tableId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const table = await this.table(tableId, user, scope);

    if (!(await this.findToken(tableId))) {
      return this.view(
        await this.insertToken(table, user.claims.sub),
        table.code,
      );
    }

    const [row] = await this.db()('qr_table_tokens')
      .withSchema(APP)
      .where({ table_id: tableId })
      .update({
        token: newToken(),
        is_active: true,
        regenerated_count: this.db().raw('regenerated_count + 1'),
        generated_at: new Date(),
        generated_by: user.claims.sub,
        unbound_at: null,
        unbound_by: null,
      })
      .returning<TableTokenRow[]>('*');

    return this.view(row, table.code);
  }

  async setBound(
    tableId: string,
    bound: boolean,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const table = await this.table(tableId, user, scope);

    if (!(await this.findToken(tableId))) {
      throw new NotFoundException({
        code: 'QR_TOKEN_NOT_FOUND',
        message: 'This table has no QR token yet.',
      });
    }

    const [row] = await this.db()('qr_table_tokens')
      .withSchema(APP)
      .where({ table_id: tableId })
      .update(
        bound
          ? { is_active: true, unbound_at: null, unbound_by: null }
          : {
              is_active: false,
              unbound_at: new Date(),
              unbound_by: user.claims.sub,
            },
      )
      .returning<TableTokenRow[]>('*');

    return this.view(row, table.code);
  }

  /* tokens for every active table of the branch that has none */
  async generateAll(
    branchId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, branchId);
    this.assertManage(user, branchId);

    const missing = await this.db()('tbl_tables as t')
      .withSchema(APP)
      .leftJoin('qr_table_tokens as q', 'q.table_id', 't.id')
      .where({ 't.branch_id': branchId, 't.is_active': true })
      .whereNull('q.table_id')
      .select<TableLite[]>(
        't.id',
        't.branch_id',
        't.section_id',
        't.code',
        't.status',
        't.is_active',
        't.merged_into',
      );

    for (const table of missing) await this.insertToken(table, user.claims.sub);

    return { branch_id: branchId, created: missing.length };
  }

  /* F17 - everything the print shop / printer needs, per table */
  async sheet(
    branchId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, branchId);
    this.assertManage(user, branchId);

    const base = publicBase();
    const rows = await this.db()('tbl_tables as t')
      .withSchema(APP)
      .join('tbl_sections as s', 's.id', 't.section_id')
      .leftJoin('qr_table_tokens as q', 'q.table_id', 't.id')
      .where({ 't.branch_id': branchId, 't.is_active': true })
      .orderBy([
        { column: 's.sort_order' },
        { column: 's.name' },
        { column: 't.code' },
      ])
      .select<SheetRow[]>(
        't.id as table_id',
        't.code as table_code',
        't.seats as seats',
        's.id as section_id',
        's.name as section_name',
        'q.token as token',
        'q.is_active as is_active',
        'q.regenerated_count as regenerated_count',
        'q.generated_at as generated_at',
      );

    /*
     * Q1: a plain list (the old { branch_id, base_url, tables } wrapper is gone).
     * `code` is the table code (table_code is kept for older screens).
     */
    return rows.map((r) => ({
      table_id: r.table_id,
      code: r.table_code,
      table_code: r.table_code,
      seats: r.seats,
      section_id: r.section_id,
      section_name: r.section_name,
      token: r.token,
      qr_path: r.token ? `/qr/t/${r.token}` : null,
      qr_url: r.token && base ? `${base}/qr/t/${r.token}` : null,
      bound: r.token !== null && r.is_active === true,
      is_active: r.is_active,
      regenerated_count: r.regenerated_count,
      generated_at: r.generated_at,
    }));
  }

  /* ---------- section waiters ---------- */

  private async section(
    sectionId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<{ id: string; branch_id: string; name: string }> {
    const section = await this.db()('tbl_sections')
      .withSchema(APP)
      .where({ id: sectionId })
      .select<{ id: string; branch_id: string; name: string }[]>(
        'id',
        'branch_id',
        'name',
      )
      .first();

    if (!section) {
      throw new NotFoundException({
        code: 'TBL_SECTION_NOT_FOUND',
        message: 'Section was not found.',
      });
    }

    assertBranchInScope(scope, section.branch_id);
    this.assertManage(user, section.branch_id);

    return section;
  }

  async getWaiters(
    sectionId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const section = await this.section(sectionId, user, scope);
    const waiters = await this.db()('qr_section_waiters as w')
      .withSchema(APP)
      .join('sec_users as u', 'u.id', 'w.user_id')
      .where('w.section_id', sectionId)
      .orderBy('u.full_name')
      .select<{ user_id: string; full_name: string }[]>(
        'w.user_id as user_id',
        'u.full_name as full_name',
      );

    return { section_id: section.id, section_name: section.name, waiters };
  }

  async setWaiters(
    sectionId: string,
    userIds: string[],
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const section = await this.section(sectionId, user, scope);
    const ids = [...new Set(userIds)];

    if (ids.length > 0) {
      const found = await this.db()('sec_users')
        .withSchema(APP)
        .whereIn('id', ids)
        .where({ status: 'active' })
        .select<{ id: string }[]>('id');

      if (found.length !== ids.length) {
        throw new UnprocessableEntityException({
          code: 'QR_WAITER_INVALID',
          message: 'Some employees do not exist or are not active.',
        });
      }
    }

    await this.db().transaction(async (trx) => {
      await trx('qr_section_waiters')
        .withSchema(APP)
        .where({ section_id: sectionId })
        .delete();

      if (ids.length > 0) {
        await trx('qr_section_waiters')
          .withSchema(APP)
          .insert(
            ids.map((id) => ({
              section_id: sectionId,
              user_id: id,
              branch_id: section.branch_id,
            })),
          );
      }
    });

    return this.getWaiters(sectionId, user, scope);
  }
}
