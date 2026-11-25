import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type { MergeTablesDto } from './dto/ops.dto';
import { ACTIVE_STATUSES } from './orders.types';
import type { TableRow } from './orders.types';
import { PosQrNotifyService } from './pos-qr-notify.service';

const APP = 'app';

/* D2: tables can only be merged while they are empty. */
@Injectable()
export class TableOpsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly qr: PosQrNotifyService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async merge(dto: MergeTablesDto, scope: DataScope) {
    const ids = [...new Set([dto.primary_table_id, ...dto.table_ids])];

    if (ids.length < 2) {
      throw new UnprocessableEntityException({
        code: 'TBL_MERGE_NEEDS_TWO',
        message: 'Pick at least two different tables.',
      });
    }

    await this.db().transaction(async (trx) => {
      const tables = await trx('tbl_tables')
        .withSchema(APP)
        .whereIn('id', ids)
        .forUpdate()
        .select<TableRow[]>('*');

      if (tables.length !== ids.length) {
        throw new NotFoundException({
          code: 'TBL_TABLE_NOT_FOUND',
          message: 'A table was not found.',
        });
      }

      const branchId = tables[0].branch_id;

      assertBranchInScope(scope, branchId);

      for (const table of tables) {
        if (
          table.branch_id !== branchId ||
          !table.is_active ||
          table.merged_into ||
          table.status !== 'available'
        ) {
          throw new ConflictException({
            code: 'TBL_MERGE_NOT_EMPTY',
            message: 'Only empty tables of the same branch can be merged.',
            table_id: table.id,
          });
        }
      }

      const busy = await trx('pos_orders')
        .withSchema(APP)
        .whereIn('table_id', ids)
        .whereIn('status', ACTIVE_STATUSES)
        .select<{ id: string }[]>('id')
        .first();

      if (busy) {
        throw new ConflictException({
          code: 'TBL_MERGE_NOT_EMPTY',
          message: 'A table has an open order.',
        });
      }

      await trx('tbl_tables')
        .withSchema(APP)
        .whereIn(
          'id',
          ids.filter((id) => id !== dto.primary_table_id),
        )
        .update({
          merged_into: dto.primary_table_id,
          status: 'occupied',
          updated_at: new Date(),
        });
    });

    return this.group(dto.primary_table_id, scope);
  }

  async group(primaryId: string, scope: DataScope) {
    const primary = await this.db()('tbl_tables')
      .withSchema(APP)
      .where({ id: primaryId })
      .select<TableRow[]>('*')
      .first();

    if (!primary) {
      throw new NotFoundException({
        code: 'TBL_TABLE_NOT_FOUND',
        message: 'Table was not found.',
      });
    }

    assertBranchInScope(scope, primary.branch_id);

    const members = await this.db()('tbl_tables')
      .withSchema(APP)
      .where({ merged_into: primaryId })
      .select<TableRow[]>('*');

    return {
      primary,
      members,
      total_seats: primary.seats + members.reduce((sum, m) => sum + m.seats, 0),
    };
  }

  async unmerge(primaryId: string, scope: DataScope) {
    const group = await this.group(primaryId, scope);
    const busy = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ table_id: primaryId })
      .whereIn('status', ACTIVE_STATUSES)
      .select<{ id: string }[]>('id')
      .first();

    if (busy) {
      throw new ConflictException({
        code: 'TBL_TABLE_HAS_ORDER',
        message: 'The table has an open order.',
      });
    }

    await this.db()('tbl_tables')
      .withSchema(APP)
      .where({ merged_into: primaryId })
      .update({
        merged_into: null,
        status: 'available',
        updated_at: new Date(),
      });
    await this.qr.freed(primaryId, 'table_released');

    return {
      primary: group.primary,
      members: [],
      total_seats: group.primary.seats,
    };
  }
}
