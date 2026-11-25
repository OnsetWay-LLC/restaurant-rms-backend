import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';
import { UomConversionService } from '../uom/uom-conversion.service';

import type { ListSuggestionsQueryDto } from './dto/trf-wave.dto';
import { TrfSettingsService } from './trf-settings.service';
import { TransfersService } from './transfers.service';
import type {
  SuggestionConvertResult,
  SuggestionGenerateResult,
  TransferSuggestion,
} from './trf-wave.types';

const APP_SCHEMA = 'app';

interface OpenAlertRow {
  alert_id: string;
  item_id: string;
  branch_id: string | null;
  current_qty: string;
  reorder_level: string;
  reorder_qty: string | null;
  reorder_uom_id: string | null;
  base_uom_id: string;
}

interface IdRow {
  id: string;
}

interface SourceRow {
  source_warehouse_id: string;
}

/*
 * FR-TRF-028 — transfer suggestions from the reorder alerts (FR-INV-009).
 * For an open alert (item + branch) the destination is the branch's
 * first active warehouse; the source is the first supply link, by
 * priority, whose warehouse has the item available (stock minus
 * reservations). The user converts suggestions into draft transfers —
 * nothing moves without the normal request / approval path.
 */
@Injectable()
export class TrfSuggestionsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: TrfSettingsService,
    private readonly uom: UomConversionService,
    private readonly transfers: TransfersService,
  ) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  async list(query: ListSuggestionsQueryDto): Promise<TransferSuggestion[]> {
    const rows: unknown = await this.knex
      .from(`${APP_SCHEMA}.trf_suggestions as s`)
      .join(`${APP_SCHEMA}.inv_items as i`, 'i.id', 's.item_id')
      .join(`${APP_SCHEMA}.warehouses as sw`, 'sw.id', 's.source_warehouse_id')
      .join(
        `${APP_SCHEMA}.warehouses as dw`,
        'dw.id',
        's.destination_warehouse_id',
      )
      .select(
        's.id',
        's.alert_id',
        's.item_id',
        'i.sku as item_sku',
        'i.name as item_name',
        's.source_warehouse_id',
        'sw.name as source_warehouse_name',
        's.destination_warehouse_id',
        'dw.name as destination_warehouse_name',
        's.suggested_qty',
        's.source_available_qty',
        's.status',
        's.transfer_id',
        's.created_at',
      )
      .modify((builder) => {
        if (query.status) {
          void builder.where('s.status', query.status);
        }
      })
      .orderBy('s.created_at', 'desc');

    return rows as TransferSuggestion[];
  }

  /*
   * Job / POST /transfers/suggestions/generate.
   */
  async generate(): Promise<SuggestionGenerateResult> {
    const result: SuggestionGenerateResult = { created: 0, expired: 0 };
    const settings = await this.settings.get();

    if (!settings.suggestions_enabled) {
      return result;
    }

    /* the need is gone (alert resolved) */
    result.expired = await this.knex('trf_suggestions')
      .withSchema(APP_SCHEMA)
      .where('status', 'open')
      .whereIn(
        'alert_id',
        this.knex('inv_reorder_alerts')
          .withSchema(APP_SCHEMA)
          .select('id')
          .where({ status: 'resolved' }),
      )
      .update({ status: 'expired', decided_at: new Date() });

    const alerts = await this.knex
      .from(`${APP_SCHEMA}.inv_reorder_alerts as a`)
      .join(`${APP_SCHEMA}.inv_items as i`, 'i.id', 'a.item_id')
      .where('a.status', 'open')
      .whereNotExists(
        this.knex
          .from(`${APP_SCHEMA}.trf_suggestions as s`)
          .select(this.knex.raw('1'))
          .whereRaw('s.alert_id = a.id')
          .where('s.status', 'open'),
      )
      .select<OpenAlertRow[]>(
        'a.id as alert_id',
        'a.item_id',
        'a.branch_id',
        'a.current_qty',
        'a.reorder_level',
        'i.reorder_qty',
        'i.reorder_uom_id',
        'i.base_uom_id',
      );

    for (const alert of alerts) {
      if (await this.suggestFor(alert)) {
        result.created += 1;
      }
    }

    return result;
  }

  private async suggestFor(alert: OpenAlertRow): Promise<boolean> {
    const destination = await this.knex('warehouses')
      .withSchema(APP_SCHEMA)
      .where({ is_system: false })
      .whereNull('archived_at')
      .where({ status: 'active' })
      .modify((builder) => {
        if (alert.branch_id) {
          void builder.where({ branch_id: alert.branch_id });
        } else {
          void builder.whereNull('branch_id');
        }
      })
      .orderBy([
        { column: 'created_at', order: 'asc' },
        { column: 'code', order: 'asc' },
      ])
      .first<IdRow | undefined>('id');

    if (!destination) {
      return false;
    }

    const links = await this.knex('warehouse_supply_links')
      .withSchema(APP_SCHEMA)
      .where({
        target_warehouse_id: destination.id,
        source_type: 'warehouse',
        is_active: true,
      })
      .orderBy('priority', 'asc')
      .select<SourceRow[]>('source_warehouse_id');

    const need = Decimal.max(
      new Decimal(alert.reorder_level).minus(alert.current_qty),
      0,
    );
    const orderQty = await this.reorderQtyInBase(alert);
    const wanted = Decimal.max(need, orderQty);

    if (wanted.lte(0)) {
      return false;
    }

    for (const link of links) {
      const available = await this.availableAt(
        link.source_warehouse_id,
        alert.item_id,
      );

      if (available.lte(0)) {
        continue;
      }

      const qty = Decimal.min(wanted, available);

      await this.knex('trf_suggestions')
        .withSchema(APP_SCHEMA)
        .insert({
          alert_id: alert.alert_id,
          item_id: alert.item_id,
          source_warehouse_id: link.source_warehouse_id,
          destination_warehouse_id: destination.id,
          suggested_qty: qty.toFixed(4),
          source_available_qty: available.toFixed(4),
        });

      return true;
    }

    return false;
  }

  private async reorderQtyInBase(alert: OpenAlertRow): Promise<Decimal> {
    if (!alert.reorder_qty || new Decimal(alert.reorder_qty).lte(0)) {
      return new Decimal(0);
    }

    if (!alert.reorder_uom_id || alert.reorder_uom_id === alert.base_uom_id) {
      return new Decimal(alert.reorder_qty);
    }

    try {
      const converted = await this.uom.convert({
        item_id: alert.item_id,
        from_unit_id: alert.reorder_uom_id,
        to_unit_id: alert.base_uom_id,
        qty: Number(alert.reorder_qty),
      });

      return new Decimal(converted.qty_converted);
    } catch {
      return new Decimal(0);
    }
  }

  /*
   * Stock of the item in the warehouse minus what is already held:
   * general reservations (FR-INV-010) and open transfer reservations.
   */
  private async availableAt(
    warehouseId: string,
    itemId: string,
  ): Promise<Decimal> {
    const result: { rows: { qty: string }[] } = await this.knex.raw(
      `
      SELECT (
        COALESCE((SELECT SUM(qty_signed) FROM ${APP_SCHEMA}.inv_stock_movements
                   WHERE warehouse_id = ? AND item_id = ?), 0)
        - COALESCE((SELECT SUM(qty - consumed_qty - released_qty)
                      FROM ${APP_SCHEMA}.inv_stock_reservations
                     WHERE warehouse_id = ? AND item_id = ?
                       AND status = 'active'), 0)
        - COALESCE((SELECT SUM(l.reserved_qty)
                      FROM ${APP_SCHEMA}.trf_transfer_lines l
                      JOIN ${APP_SCHEMA}.trf_transfers t ON t.id = l.transfer_id
                     WHERE t.source_warehouse_id = ? AND l.item_id = ?
                       AND t.status IN ('pending_approval', 'approved')), 0)
      )::text AS qty
      `,
      [warehouseId, itemId, warehouseId, itemId, warehouseId, itemId],
    );

    return new Decimal(result.rows[0]?.qty ?? 0);
  }

  async dismiss(id: string, actorUserId: string): Promise<void> {
    const updated = await this.knex('trf_suggestions')
      .withSchema(APP_SCHEMA)
      .where({ id, status: 'open' })
      .update({
        status: 'dismissed',
        decided_at: new Date(),
        decided_by: actorUserId,
      });

    if (updated === 0) {
      throw new NotFoundException({
        code: 'SUGGESTION_NOT_FOUND',
        message: 'Open suggestion not found.',
      });
    }
  }

  /*
   * One draft transfer per source → destination pair.
   */
  async convert(
    ids: string[],
    actorUserId: string,
    scope: DataScope,
  ): Promise<SuggestionConvertResult> {
    const rows = await this.knex('trf_suggestions as s')
      .withSchema(APP_SCHEMA)
      .join(`${APP_SCHEMA}.inv_items as i`, 'i.id', 's.item_id')
      .whereIn('s.id', ids)
      .where('s.status', 'open')
      .select<
        {
          id: string;
          item_id: string;
          base_uom_id: string;
          source_warehouse_id: string;
          destination_warehouse_id: string;
          suggested_qty: string;
        }[]
      >(
        's.id',
        's.item_id',
        'i.base_uom_id',
        's.source_warehouse_id',
        's.destination_warehouse_id',
        's.suggested_qty',
      );

    if (rows.length !== new Set(ids).size) {
      throw new UnprocessableEntityException({
        code: 'SUGGESTION_NOT_OPEN',
        message: 'Some suggestions do not exist or are no longer open.',
      });
    }

    const groups = new Map<string, typeof rows>();

    for (const row of rows) {
      const key = `${row.source_warehouse_id}|${row.destination_warehouse_id}`;

      groups.set(key, [...(groups.get(key) ?? []), row]);
    }

    const result: SuggestionConvertResult = { transfers: [] };

    for (const group of groups.values()) {
      const detail = await this.transfers.createTransfer(
        {
          source_warehouse_id: group[0].source_warehouse_id,
          destination_warehouse_id: group[0].destination_warehouse_id,
          notes: 'Created from reorder suggestions',
          lines: group.map((row) => ({
            item_id: row.item_id,
            qty: Number(row.suggested_qty),
            uom_id: row.base_uom_id,
          })),
        },
        actorUserId,
        scope,
      );

      await this.knex('trf_suggestions')
        .withSchema(APP_SCHEMA)
        .whereIn(
          'id',
          group.map((row) => row.id),
        )
        .update({
          status: 'converted',
          transfer_id: detail.id,
          decided_at: new Date(),
          decided_by: actorUserId,
        });

      result.transfers.push({
        id: detail.id,
        transfer_number: detail.transfer_number,
        lines: group.length,
      });
    }

    return result;
  }
}
