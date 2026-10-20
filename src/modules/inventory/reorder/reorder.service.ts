import {
  HttpException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { isBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { NotificationsService } from '../../notifications/notifications.service';
import { UomConversionService } from '../../uom/uom-conversion.service';

import type { ListReorderAlertsQueryDto } from './dto/list-reorder-alerts-query.dto';
import type { UpdateReorderPolicyDto } from './dto/update-reorder-policy.dto';

import { ReorderRepository } from './reorder.repository';

import type {
  ReorderAlertListResult,
  ReorderAlertRow,
  ReorderAlertView,
  ReorderItemRow,
  ReorderPolicyView,
  ReorderSeverity,
  ResolvedReason,
} from './reorder.types';

const INCOMPATIBLE_UOM_CODES = new Set([
  'CONVERSION_PATH_NOT_FOUND',
  'DENSITY_NOT_APPLICABLE',
  'DENSITY_NOT_DEFINED',
]);

function getErrorCode(error: HttpException): string | undefined {
  const response = error.getResponse();

  if (typeof response === 'object' && response !== null && 'code' in response) {
    const code = (response as { code?: unknown }).code;

    return typeof code === 'string' ? code : undefined;
  }

  return undefined;
}

function branchKey(branchId: string | null): string {
  return branchId ?? '-';
}

/*
 * FR-INV-009 / BR-INV-14 — reorder level and alerts.
 *
 * - The level is checked after every movement, in the movement's
 *   transaction (the item row is already locked there).
 * - Balance per branch; branch_id NULL = the parent (restaurant).
 * - One open alert per item + branch: a further drop only refreshes
 *   current_qty; going above the level resolves it
 *   (stock_replenished).
 */
@Injectable()
export class ReorderService {
  constructor(
    private readonly reorderRepository: ReorderRepository,
    private readonly uomConversionService: UomConversionService,
    private readonly notifications: NotificationsService,
  ) {}

  /*
   * Called by StockMovementsService.postMovement.
   */
  async evaluate(
    trx: Knex.Transaction,
    itemId: string,
    branchId: string | null,
  ): Promise<void> {
    const item = await this.reorderRepository.findItem(itemId, trx);

    if (!item || item.reorder_level_base === null) {
      return;
    }

    const balances = await this.reorderRepository.findBranchBalances(
      trx,
      itemId,
      branchId,
    );

    const qty = new Decimal(balances[0]?.qty ?? 0);

    await this.applyCheck(
      trx,
      item.id,
      branchId,
      qty,
      new Decimal(item.reorder_level_base),
      'stock_replenished',
    );
  }

  async getPolicy(
    itemId: string,
    scope: DataScope,
  ): Promise<ReorderPolicyView> {
    const item = await this.reorderRepository.findItem(itemId);

    if (!item) {
      throw this.itemNotFound();
    }

    return this.buildPolicyView(item, scope);
  }

  /*
   * FR-INV-009 — PUT /inventory/items/:id/reorder-policy.
   */
  async setPolicy(
    itemId: string,
    dto: UpdateReorderPolicyDto,
    scope: DataScope,
  ): Promise<ReorderPolicyView> {
    const item = await this.reorderRepository.findItem(itemId);

    if (!item) {
      throw this.itemNotFound();
    }

    if (item.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'ITEM_NOT_FOUND_OR_INACTIVE',
        message: 'Item not found or inactive.',
      });
    }

    let changes: Record<string, unknown>;
    let levelBase: Decimal | null = null;

    if (dto.reorder_level === null) {
      changes = {
        reorder_level: null,
        reorder_qty: null,
        reorder_uom_id: null,
        reorder_level_base: null,
      };
    } else {
      const level = new Decimal(dto.reorder_level);

      if (!level.gt(0)) {
        throw new UnprocessableEntityException({
          code: 'INVALID_REORDER_LEVEL',
          message: 'reorder_level must be greater than zero.',
        });
      }

      const reorderQty =
        dto.reorder_qty === undefined || dto.reorder_qty === null
          ? null
          : new Decimal(dto.reorder_qty);

      if (reorderQty !== null && !reorderQty.gt(0)) {
        throw new UnprocessableEntityException({
          code: 'INVALID_REORDER_QTY',
          message: 'reorder_qty must be greater than zero.',
        });
      }

      const uomId = dto.reorder_uom_id ?? item.base_uom_id;

      levelBase =
        uomId === item.base_uom_id
          ? level
          : await this.convertToBase(item, uomId, level);

      changes = {
        reorder_level: level.toFixed(4),
        reorder_qty: reorderQty?.toFixed(4) ?? null,
        reorder_uom_id: uomId,
        reorder_level_base: levelBase.toFixed(4),
      };
    }

    await this.reorderRepository.transaction(async (trx) => {
      const locked = await this.reorderRepository.lockItem(trx, item.id);

      if (!locked) {
        throw this.itemNotFound();
      }

      await this.reorderRepository.updateItemPolicy(trx, item.id, {
        ...changes,
        updated_at: new Date(),
      });

      await this.recheckAllBranches(trx, item.id, levelBase);
    });

    return this.getPolicy(item.id, scope);
  }

  async listAlerts(
    query: ListReorderAlertsQueryDto,
    scope: DataScope,
  ): Promise<ReorderAlertListResult> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const filters = {
      status: query.status ?? 'open',
      branch_id: query.branch_id,
      item_id: query.item_id,
      limit,
      offset: (page - 1) * limit,
    };

    const [rows, total] = await Promise.all([
      this.reorderRepository.findAlerts(filters, scope),
      this.reorderRepository.countAlerts(filters, scope),
    ]);

    return {
      items: rows.map((row) => this.toAlertView(row)),
      total,
      page,
      limit,
    };
  }

  /*
   * After a policy change: re-check every branch that holds the item or
   * has an open alert. No level → close every open alert.
   */
  private async recheckAllBranches(
    trx: Knex.Transaction,
    itemId: string,
    levelBase: Decimal | null,
  ): Promise<void> {
    const openAlerts = await this.reorderRepository.findOpenAlertsOfItem(
      trx,
      itemId,
    );

    if (levelBase === null) {
      for (const alert of openAlerts) {
        await this.resolve(trx, alert.id, 'policy_removed');
      }

      return;
    }

    const balances = await this.reorderRepository.findBranchBalances(
      trx,
      itemId,
    );

    const qtyByBranch = new Map<
      string,
      { branch_id: string | null; qty: Decimal }
    >();

    for (const alert of openAlerts) {
      qtyByBranch.set(branchKey(alert.branch_id), {
        branch_id: alert.branch_id,
        qty: new Decimal(0),
      });
    }

    for (const row of balances) {
      qtyByBranch.set(branchKey(row.branch_id), {
        branch_id: row.branch_id,
        qty: new Decimal(row.qty),
      });
    }

    for (const entry of qtyByBranch.values()) {
      await this.applyCheck(
        trx,
        itemId,
        entry.branch_id,
        entry.qty,
        levelBase,
        'policy_changed',
      );
    }
  }

  private async applyCheck(
    trx: Knex.Transaction,
    itemId: string,
    branchId: string | null,
    qty: Decimal,
    level: Decimal,
    resolveReason: ResolvedReason,
  ): Promise<void> {
    const open = await this.reorderRepository.findOpenAlert(
      trx,
      itemId,
      branchId,
    );

    if (qty.lte(level)) {
      if (open) {
        await this.reorderRepository.updateAlert(trx, open.id, {
          current_qty: qty.toFixed(4),
          reorder_level: level.toFixed(4),
          updated_at: new Date(),
        });

        /*
         * A further drop that empties the stock → out of stock (once
         * per alert).
         */
        if (qty.lte(0) && new Decimal(open.current_qty).gt(0)) {
          await this.notifyAlert(trx, open.id, itemId, branchId, qty, level);
        }
      } else {
        const alertId = await this.reorderRepository.insertAlert(trx, {
          item_id: itemId,
          branch_id: branchId,
          current_qty: qty.toFixed(4),
          reorder_level: level.toFixed(4),
          status: 'open',
        });

        await this.notifyAlert(trx, alertId, itemId, branchId, qty, level);
      }

      return;
    }

    if (open) {
      await this.resolve(trx, open.id, resolveReason);
    }
  }

  private async resolve(
    trx: Knex.Transaction,
    alertId: string,
    reason: ResolvedReason,
  ): Promise<void> {
    await this.reorderRepository.updateAlert(trx, alertId, {
      status: 'resolved',
      resolved_at: new Date(),
      resolved_reason: reason,
      updated_at: new Date(),
    });

    await this.notifications.resolve(trx, {
      kind: 'reorder_alert',
      id: alertId,
    });
  }

  /*
   * NTF — inventory.reorder_needed (at or below the level) or
   * inventory.out_of_stock (nothing left), to the branch's alert
   * viewers. Closed when the alert is resolved.
   */
  private async notifyAlert(
    trx: Knex.Transaction,
    alertId: string,
    itemId: string,
    branchId: string | null,
    qty: Decimal,
    level: Decimal,
  ): Promise<void> {
    const item = await this.reorderRepository.findItem(itemId, trx);

    if (!item) {
      return;
    }

    const outOfStock = qty.lte(0);
    const type = outOfStock
      ? 'inventory.out_of_stock'
      : 'inventory.reorder_needed';

    await this.notifications.notify(trx, {
      type,
      params: {
        item_name: item.name,
        sku: item.sku,
        current_qty: qty.toFixed(2),
        reorder_level: level.toFixed(2),
        uom_code: await this.notifications.unitCode(trx, item.base_uom_id),
        uom_name: await this.notifications.unitName(trx, item.base_uom_id),
      },
      entity: { kind: 'reorder_alert', id: alertId, label: item.name },
      branchId,
      recipients: {
        permissions: [{ code: 'inv.reorder_alert.view', branchId }],
      },
      groupKey: outOfStock ? undefined : `${type}:${branchId ?? '-'}`,
      dedupeKey: `${type}:${alertId}`,
    });
  }

  private async buildPolicyView(
    item: ReorderItemRow,
    scope: DataScope,
  ): Promise<ReorderPolicyView> {
    const [balances, openAlerts] = await Promise.all([
      this.reorderRepository.findItemBranchBalances(item.id),
      this.reorderRepository.findItemOpenAlerts(item.id),
    ]);

    const visible = balances.filter((row) =>
      isBranchInScope(scope, row.branch_id),
    );

    const names = await this.reorderRepository.findBranchNames(
      visible
        .map((row) => row.branch_id)
        .filter((id): id is string => id !== null),
    );
    const nameById = new Map(names.map((row) => [row.id, row.name]));

    const level =
      item.reorder_level_base !== null
        ? new Decimal(item.reorder_level_base)
        : null;

    return {
      item_id: item.id,
      sku: item.sku,
      name: item.name,
      base_uom_id: item.base_uom_id,
      reorder_level: item.reorder_level,
      reorder_qty: item.reorder_qty,
      reorder_uom_id: item.reorder_uom_id,
      reorder_level_base: item.reorder_level_base,
      branches: visible.map((row) => ({
        branch_id: row.branch_id,
        branch_name:
          row.branch_id === null ? null : (nameById.get(row.branch_id) ?? null),
        qty_on_hand: new Decimal(row.qty).toFixed(4),
        below_level: level !== null && new Decimal(row.qty).lte(level),
        open_alert_id:
          openAlerts.find((alert) => alert.branch_id === row.branch_id)?.id ??
          null,
      })),
    };
  }

  private toAlertView(row: ReorderAlertRow): ReorderAlertView {
    const current = new Decimal(row.current_qty);
    const level = new Decimal(row.reorder_level);

    let severity: ReorderSeverity = 'normal';

    if (current.lte(0)) {
      severity = 'critical';
    } else if (current.lte(level.div(2))) {
      severity = 'high';
    }

    return {
      ...row,
      shortage_qty: Decimal.max(level.minus(current), 0).toFixed(4),
      severity,
    };
  }

  private async convertToBase(
    item: ReorderItemRow,
    fromUnitId: string,
    qty: Decimal,
  ): Promise<Decimal> {
    try {
      const result = await this.uomConversionService.convert({
        item_id: item.id,
        from_unit_id: fromUnitId,
        to_unit_id: item.base_uom_id,
        qty: qty.toNumber(),
      });

      return new Decimal(result.qty_converted).toDecimalPlaces(
        4,
        Decimal.ROUND_HALF_UP,
      );
    } catch (error) {
      if (error instanceof HttpException) {
        const code = getErrorCode(error);

        if (code && INCOMPATIBLE_UOM_CODES.has(code)) {
          throw new UnprocessableEntityException({
            code: 'INCOMPATIBLE_UOM',
            message: 'The unit cannot be converted to the item base unit.',
          });
        }
      }

      throw error;
    }
  }

  private itemNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'ITEM_NOT_FOUND',
      message: 'Item not found',
    });
  }
}
