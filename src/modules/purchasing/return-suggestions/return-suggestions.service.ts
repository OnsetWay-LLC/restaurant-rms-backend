import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { PurchaseEventsService } from '../common/document-events.service';

import type {
  DecideReturnSuggestionDto,
  ListReturnSuggestionsQueryDto,
} from './dto/return-suggestion.dto';

const APP = 'app';

export interface RejectedReceiptLine {
  id: string;
  item_id: string;
  uom_id: string;
  qty_rejected: string;
  unit_cost: string;
  reject_reason_code: string | null;
  reject_reason: string | null;
}

export interface ReturnSuggestionLineView {
  id: string;
  receipt_line_id: string;
  item_id: string;
  item_name: string | null;
  uom_id: string;
  qty: string;
  unit_cost: string;
  reject_reason_code: string | null;
  reject_reason: string | null;
}

export interface ReturnSuggestionView {
  id: string;
  receipt_id: string;
  grn_number: string;
  supplier_id: string;
  supplier_name: string;
  branch_id: string;
  status: 'draft' | 'confirmed' | 'dismissed';
  decision_note: string | null;
  decided_at: Date | null;
  decided_by: string | null;
  created_at: Date;
  total_qty: string;
  lines?: ReturnSuggestionLineView[];
}

export interface PaginatedReturnSuggestions {
  items: ReturnSuggestionView[];
  total: number;
  page: number;
  limit: number;
}

const HEADER_SQL = `
  SELECT rs.id, rs.receipt_id, g.grn_number, rs.supplier_id, s.name AS supplier_name,
         rs.branch_id, rs.status, rs.decision_note, rs.decided_at, rs.decided_by,
         rs.created_at,
         COALESCE((SELECT SUM(l.qty) FROM ${APP}.pur_return_suggestion_lines l
                    WHERE l.suggestion_id = rs.id), 0)::text AS total_qty
    FROM ${APP}.pur_return_suggestions rs
    JOIN ${APP}.pur_goods_receipts g ON g.id = rs.receipt_id
    JOIN ${APP}.pur_suppliers s ON s.id = rs.supplier_id
`;

/*
 * FR-PUR-009 — when a receipt is posted with rejected quantities the
 * system opens ONE return suggestion (status draft) for the receipt,
 * prefilled with the rejected lines and their reason codes.
 *
 * The rejected quantity never entered the stock (BR-PUR-05), so the
 * suggestion has no stock or accounting effect: "confirm" records that
 * the goods go back to the supplier, "dismiss" that they do not. A
 * return of stock that WAS received is still made with the normal
 * return documents.
 */
@Injectable()
export class ReturnSuggestionsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly events: PurchaseEventsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* called inside the receipt post transaction */
  async createWithin(
    trx: Knex.Transaction,
    receipt: { id: string; supplier_id: string; branch_id: string },
    lines: RejectedReceiptLine[],
    actorUserId: string,
  ): Promise<string | null> {
    const rejected = lines.filter((line) =>
      new Decimal(line.qty_rejected).gt(0),
    );

    if (rejected.length === 0) return null;

    const [header] = await trx('pur_return_suggestions')
      .withSchema(APP)
      .insert({
        receipt_id: receipt.id,
        supplier_id: receipt.supplier_id,
        branch_id: receipt.branch_id,
        status: 'draft',
        created_by: actorUserId,
      })
      .onConflict('receipt_id')
      .ignore()
      .returning<{ id: string }[]>('id');

    if (!header) return null;

    await trx('pur_return_suggestion_lines')
      .withSchema(APP)
      .insert(
        rejected.map((line) => ({
          suggestion_id: header.id,
          receipt_line_id: line.id,
          item_id: line.item_id,
          uom_id: line.uom_id,
          qty: new Decimal(line.qty_rejected).toFixed(4),
          unit_cost: new Decimal(line.unit_cost).toFixed(4),
          reject_reason_code: line.reject_reason_code,
          reject_reason: line.reject_reason,
        })),
      );
    await this.events.log(trx, {
      type: 'receipt',
      id: receipt.id,
      event: 'return_suggested',
      note: `${rejected.length} rejected line(s)`,
      actorUserId,
    });

    return header.id;
  }

  /*
   * P2: a reversed receipt can no longer send goods back — its open
   * suggestion is dismissed (called inside the receipt reverse transaction).
   */
  async dismissForReversedReceipt(
    trx: Knex.Transaction,
    receiptId: string,
    actorUserId: string,
  ): Promise<void> {
    await trx('pur_return_suggestions')
      .withSchema(APP)
      .where({ receipt_id: receiptId, status: 'draft' })
      .update({
        status: 'dismissed',
        decision_note: 'The goods receipt was reversed.',
        decided_at: new Date(),
        decided_by: actorUserId,
      });
  }

  async list(
    query: ListReturnSuggestionsQueryDto,
    scope: DataScope,
  ): Promise<PaginatedReturnSuggestions> {
    const where: string[] = ['TRUE'];
    const bindings: Knex.RawBinding[] = [];

    if (query.status) {
      where.push('rs.status = ?');
      bindings.push(query.status);
    }
    if (query.supplier_id) {
      where.push('rs.supplier_id = ?');
      bindings.push(query.supplier_id);
    }
    if (query.receipt_id) {
      where.push('rs.receipt_id = ?');
      bindings.push(query.receipt_id);
    }

    const result = await this.db().raw<{ rows: ReturnSuggestionView[] }>(
      `${HEADER_SQL} WHERE ${where.join(' AND ')} ORDER BY rs.created_at DESC`,
      bindings,
    );
    const visible = result.rows.filter((row) => {
      try {
        assertBranchInScope(scope, row.branch_id);

        return true;
      } catch {
        return false;
      }
    });
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;

    return {
      items: visible.slice((page - 1) * limit, page * limit),
      total: visible.length,
      page,
      limit,
    };
  }

  async get(id: string, scope: DataScope): Promise<ReturnSuggestionView> {
    const view = await this.load(this.db(), id);

    assertBranchInScope(scope, view.branch_id);

    return view;
  }

  async decide(
    id: string,
    decision: 'confirmed' | 'dismissed',
    dto: DecideReturnSuggestionDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<ReturnSuggestionView> {
    const current = await this.get(id, scope);

    await this.db().transaction(async (trx) => {
      const locked = await trx('pur_return_suggestions')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .first<{ status: string } | undefined>('status');

      if (!locked || locked.status !== 'draft') {
        throw new ConflictException({
          code: 'RETURN_SUGGESTION_DECIDED',
          message: `The suggestion is already ${locked?.status ?? 'closed'}.`,
        });
      }

      if (decision === 'confirmed') {
        const receipt = await trx('pur_goods_receipts')
          .withSchema(APP)
          .where({ id: current.receipt_id })
          .first<{ status: string } | undefined>('status');

        if (receipt?.status !== 'posted') {
          throw new UnprocessableEntityException({
            code: 'RETURN_SUGGESTION_RECEIPT_NOT_POSTED',
            message:
              'The goods receipt is not posted (reversed or cancelled): the suggestion cannot be confirmed.',
            receipt_status: receipt?.status ?? null,
          });
        }
      }

      await trx('pur_return_suggestions')
        .withSchema(APP)
        .where({ id })
        .update({
          status: decision,
          decision_note: dto.note?.trim() || null,
          decided_at: new Date(),
          decided_by: actorUserId,
        });
      await this.events.log(trx, {
        type: 'receipt',
        id: current.receipt_id,
        event:
          decision === 'confirmed' ? 'return_confirmed' : 'return_dismissed',
        note: dto.note ?? null,
        actorUserId,
      });
    });

    return this.get(id, scope);
  }

  private async load(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<ReturnSuggestionView> {
    const result = await db.raw<{ rows: ReturnSuggestionView[] }>(
      `${HEADER_SQL} WHERE rs.id = ?`,
      [id],
    );
    const view = result.rows[0];

    if (!view) {
      throw new NotFoundException({
        code: 'RETURN_SUGGESTION_NOT_FOUND',
        message: 'Return suggestion was not found.',
      });
    }

    const lines = await db.raw<{ rows: ReturnSuggestionLineView[] }>(
      `SELECT l.id, l.receipt_line_id, l.item_id, i.name AS item_name, l.uom_id,
              l.qty::text AS qty, l.unit_cost::text AS unit_cost,
              l.reject_reason_code, l.reject_reason
         FROM ${APP}.pur_return_suggestion_lines l
         LEFT JOIN ${APP}.inv_items i ON i.id = l.item_id
        WHERE l.suggestion_id = ?
        ORDER BY l.id`,
      [id],
    );

    return { ...view, lines: lines.rows };
  }
}
