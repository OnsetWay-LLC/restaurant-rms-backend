import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { PosGuardsService } from '../../glue/pos-guards.service';
import type { TableHold } from '../../glue/pos-guards.service';

import type {
  CreateSectionDto,
  CreateTableDto,
  ListFloorQueryDto,
  SetTableStatusDto,
  UpdateSectionDto,
  UpdateTableDto,
} from './dto/table.dto';
import { ACTIVE_STATUSES } from './orders.types';
import type { SectionRow, TableRow } from './orders.types';
import { PosQrNotifyService } from './pos-qr-notify.service';

const APP = 'app';

export interface FloorOrder {
  table_id: string;
  id: string;
  daily_no: number;
  status: string;
  guests: number | null;
  responsible_user_id: string;
  created_at: Date;
}

function isUnique(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

/* Floor plan: sections and tables of a branch, with the order on each table. */
@Injectable()
export class TablesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly qr: PosQrNotifyService,
    private readonly posGuards: PosGuardsService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async floor(query: ListFloorQueryDto, scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);
    const includeInactive = query.include_inactive === 'true';

    const sectionsQuery = this.db()('tbl_sections')
      .withSchema(APP)
      .where({ branch_id: query.branch_id })
      .orderBy([{ column: 'sort_order' }, { column: 'name' }]);
    const tablesQuery = this.db()('tbl_tables')
      .withSchema(APP)
      .where({ branch_id: query.branch_id })
      .orderBy('code');

    if (!includeInactive) {
      void sectionsQuery.where({ is_active: true });
      void tablesQuery.where({ is_active: true });
    }

    const [sections, tables, orders, holds] = await Promise.all([
      sectionsQuery.select<SectionRow[]>('*'),
      tablesQuery.select<TableRow[]>('*'),
      this.db()('pos_orders')
        .withSchema(APP)
        .where({ branch_id: query.branch_id })
        .whereIn('status', ACTIVE_STATUSES)
        .whereNotNull('table_id')
        .select<FloorOrder[]>(
          'table_id',
          'id',
          'daily_no',
          'status',
          'guests',
          'responsible_user_id',
          'created_at',
        ),
      /* X1_REMAINING: tables a booked reservation is about to take (glue pos_table_hold_mode) */
      this.posGuards
        .holdsForBranch(query.branch_id)
        .catch(() => new Map<string, TableHold>()),
    ]);

    return {
      branch_id: query.branch_id,
      sections: sections.map((section) => ({
        ...section,
        tables: tables
          .filter((table) => table.section_id === section.id)
          .map((table) => ({
            ...table,
            order: orders.find((o) => o.table_id === table.id) ?? null,
            reservation_hold: holds.get(table.id) ?? null,
          })),
      })),
    };
  }

  async createSection(dto: CreateSectionDto, scope: DataScope) {
    assertBranchInScope(scope, dto.branch_id);

    try {
      const [row] = await this.db()('tbl_sections')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id,
          name: dto.name.trim(),
          sort_order: dto.sort_order ?? 0,
        })
        .returning<SectionRow[]>('*');

      return row;
    } catch (error) {
      if (isUnique(error)) {
        throw new ConflictException({
          code: 'TBL_SECTION_EXISTS',
          message: 'A section with this name already exists in the branch.',
        });
      }

      throw error;
    }
  }

  private async section(id: string, scope: DataScope): Promise<SectionRow> {
    const row = await this.db()('tbl_sections')
      .withSchema(APP)
      .where({ id })
      .select<SectionRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'TBL_SECTION_NOT_FOUND',
        message: 'Section was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  async updateSection(id: string, dto: UpdateSectionDto, scope: DataScope) {
    await this.section(id, scope);

    const patch: Record<string, unknown> = { updated_at: new Date() };

    if (dto.name !== undefined) patch.name = dto.name.trim();
    if (dto.sort_order !== undefined) patch.sort_order = dto.sort_order;
    if (dto.is_active !== undefined) patch.is_active = dto.is_active;

    try {
      const [row] = await this.db()('tbl_sections')
        .withSchema(APP)
        .where({ id })
        .update(patch)
        .returning<SectionRow[]>('*');

      return row;
    } catch (error) {
      if (isUnique(error)) {
        throw new ConflictException({
          code: 'TBL_SECTION_EXISTS',
          message: 'A section with this name already exists in the branch.',
        });
      }

      throw error;
    }
  }

  async createTable(dto: CreateTableDto, scope: DataScope) {
    const section = await this.section(dto.section_id, scope);

    try {
      const [row] = await this.db()('tbl_tables')
        .withSchema(APP)
        .insert({
          branch_id: section.branch_id,
          section_id: section.id,
          code: dto.code.trim(),
          seats: dto.seats ?? 4,
        })
        .returning<TableRow[]>('*');

      return row;
    } catch (error) {
      if (isUnique(error)) {
        throw new ConflictException({
          code: 'TBL_TABLE_EXISTS',
          message: 'A table with this code already exists in the branch.',
        });
      }

      throw error;
    }
  }

  async getTable(id: string, scope: DataScope): Promise<TableRow> {
    const row = await this.db()('tbl_tables')
      .withSchema(APP)
      .where({ id })
      .select<TableRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'TBL_TABLE_NOT_FOUND',
        message: 'Table was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  private async hasActiveOrder(tableId: string): Promise<boolean> {
    const row = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ table_id: tableId })
      .whereIn('status', ACTIVE_STATUSES)
      .select<{ id: string }[]>('id')
      .first();

    return !!row;
  }

  async updateTable(id: string, dto: UpdateTableDto, scope: DataScope) {
    const table = await this.getTable(id, scope);
    const patch: Record<string, unknown> = { updated_at: new Date() };

    if (dto.section_id !== undefined) {
      const section = await this.section(dto.section_id, scope);

      if (section.branch_id !== table.branch_id) {
        throw new UnprocessableEntityException({
          code: 'TBL_SECTION_OTHER_BRANCH',
          message: 'The section belongs to another branch.',
        });
      }

      patch.section_id = section.id;
    }

    if (dto.code !== undefined) patch.code = dto.code.trim();
    if (dto.seats !== undefined) patch.seats = dto.seats;

    if (dto.is_active === false && (await this.hasActiveOrder(id))) {
      throw new ConflictException({
        code: 'TBL_TABLE_HAS_ORDER',
        message: 'The table has an open order.',
      });
    }

    if (dto.is_active !== undefined) patch.is_active = dto.is_active;

    try {
      const [row] = await this.db()('tbl_tables')
        .withSchema(APP)
        .where({ id })
        .update(patch)
        .returning<TableRow[]>('*');

      return row;
    } catch (error) {
      if (isUnique(error)) {
        throw new ConflictException({
          code: 'TBL_TABLE_EXISTS',
          message: 'A table with this code already exists in the branch.',
        });
      }

      throw error;
    }
  }

  async setStatus(id: string, dto: SetTableStatusDto, scope: DataScope) {
    await this.getTable(id, scope);

    if (await this.hasActiveOrder(id)) {
      throw new ConflictException({
        code: 'TBL_TABLE_HAS_ORDER',
        message: 'The table has an open order; its status follows the order.',
      });
    }

    const current = await this.getTable(id, scope);

    if (current.merged_into) {
      throw new ConflictException({
        code: 'TBL_TABLE_MERGED',
        message: 'The table is merged into another one; unmerge it first.',
      });
    }

    const [row] = await this.db()('tbl_tables')
      .withSchema(APP)
      .where({ id })
      .update({ status: dto.status, updated_at: new Date() })
      .returning<TableRow[]>('*');

    /* a merged group is released when its main table is free again */
    if (dto.status === 'available') {
      await this.db()('tbl_tables')
        .withSchema(APP)
        .where({ merged_into: id })
        .update({
          merged_into: null,
          status: 'available',
          updated_at: new Date(),
        });
      await this.qr.freed(id, 'table_released');
    }

    return row;
  }
}
