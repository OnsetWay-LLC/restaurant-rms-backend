import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import { UomConversionService } from '../../uom/uom-conversion.service';

import type {
  CreateAccessGrantDto,
  ReplaceAllowedItemsDto,
  UpdateWarehouseRulesDto,
} from './dto/inventory-wave.dto';
import type {
  AllowedItem,
  WarehouseAccessGrant,
  WarehouseOccupancy,
  WarehouseRules,
} from './inventory-wave.types';

const APP_SCHEMA = 'app';

interface WarehouseHead {
  id: string;
  branch_id: string | null;
  storage_kind: string;
  is_system: boolean;
  archived_at: Date | null;
}

interface RulesRow extends WarehouseHead {
  temp_min: string | null;
  temp_max: string | null;
  max_capacity: string | null;
  capacity_unit_id: string | null;
  allowed_items_mode: 'off' | 'warn' | 'strict';
  allow_negative_stock: boolean;
}

interface BalanceRow {
  item_id: string;
  base_uom_id: string;
  qty: string;
}

/*
 * FR-WHS-003 allowed items · FR-WHS-004 temperature limits · FR-WHS-005
 * capacity and occupancy · FR-WHS-006 access grants · BR-WHS-12 negative
 * stock per warehouse. The checks at posting time live in
 * warehouse-rules.ts (called by the stock movements).
 *
 * Permissions are checked against the warehouse branch (a restaurant
 * level warehouse needs the tenant-wide permission), like the other
 * warehouse routes.
 */
@Injectable()
export class WarehouseRulesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly uom: UomConversionService,
  ) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /* ---------- rules ---------- */

  async getRules(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<WarehouseRules> {
    const row = await this.findRules(id);

    this.assertPermission(user, 'inv.warehouse.view', row.branch_id);

    return this.toRules(row);
  }

  async updateRules(
    id: string,
    dto: UpdateWarehouseRulesDto,
    user: AuthenticatedUserContext,
  ): Promise<WarehouseRules> {
    const row = await this.findRules(id);

    this.assertPermission(user, 'inv.warehouse.rules.manage', row.branch_id);
    this.assertUsable(row);

    const min = dto.temp_min === undefined ? row.temp_min : dto.temp_min;
    const max = dto.temp_max === undefined ? row.temp_max : dto.temp_max;

    if ((min === null) !== (max === null)) {
      throw new UnprocessableEntityException({
        code: 'TEMPERATURE_RANGE_INCOMPLETE',
        message: 'Send both temp_min and temp_max, or neither.',
      });
    }

    if (min !== null && max !== null && new Decimal(min).gte(max)) {
      throw new UnprocessableEntityException({
        code: 'TEMPERATURE_RANGE_INVALID',
        message: 'temp_min must be lower than temp_max.',
      });
    }

    const capacity =
      dto.max_capacity === undefined ? row.max_capacity : dto.max_capacity;
    const unit =
      dto.capacity_unit_id === undefined
        ? row.capacity_unit_id
        : dto.capacity_unit_id;

    if (capacity !== null && unit === null) {
      throw new UnprocessableEntityException({
        code: 'CAPACITY_UNIT_REQUIRED',
        message: 'capacity_unit_id is required with max_capacity.',
      });
    }

    if (unit !== null && dto.capacity_unit_id) {
      const found = await this.knex('uom_units')
        .withSchema(APP_SCHEMA)
        .where({ id: unit })
        .first<{ id: string } | undefined>('id');

      if (!found) {
        throw new NotFoundException({
          code: 'UNIT_NOT_FOUND',
          message: 'Unit of measure not found.',
        });
      }
    }

    const mode = dto.allowed_items_mode ?? row.allowed_items_mode;

    if (mode === 'strict') {
      const count = await this.knex('whs_allowed_items')
        .withSchema(APP_SCHEMA)
        .where({ warehouse_id: id })
        .count<{ count: string }[]>('item_id as count');

      if (Number(count[0]?.count ?? 0) === 0) {
        throw new UnprocessableEntityException({
          code: 'ALLOWED_ITEMS_EMPTY',
          message: 'Add the allowed items before switching to strict mode.',
        });
      }
    }

    await this.knex('warehouses')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update({
        temp_min: min,
        temp_max: max,
        max_capacity: capacity,
        capacity_unit_id: capacity === null ? null : unit,
        allowed_items_mode: mode,
        allow_negative_stock:
          dto.allow_negative_stock ?? row.allow_negative_stock,
        updated_at: new Date(),
      });

    return this.toRules(await this.findRules(id));
  }

  /* ---------- allowed items ---------- */

  async listAllowedItems(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<AllowedItem[]> {
    const warehouse = await this.findHead(id);

    this.assertPermission(user, 'inv.warehouse.view', warehouse.branch_id);

    return this.knex
      .from(`${APP_SCHEMA}.whs_allowed_items as a`)
      .join(`${APP_SCHEMA}.inv_items as i`, 'i.id', 'a.item_id')
      .where('a.warehouse_id', id)
      .orderBy('i.sku', 'asc')
      .select<AllowedItem[]>('a.item_id', 'i.sku', 'i.name', 'a.created_at');
  }

  async replaceAllowedItems(
    id: string,
    dto: ReplaceAllowedItemsDto,
    user: AuthenticatedUserContext,
  ): Promise<AllowedItem[]> {
    const warehouse = await this.findHead(id);

    this.assertPermission(
      user,
      'inv.warehouse.rules.manage',
      warehouse.branch_id,
    );
    this.assertUsable(warehouse);

    if (dto.item_ids.length > 0) {
      const found = await this.knex('inv_items')
        .withSchema(APP_SCHEMA)
        .whereIn('id', dto.item_ids)
        .select<{ id: string }[]>('id');

      if (found.length !== dto.item_ids.length) {
        throw new NotFoundException({
          code: 'ITEM_NOT_FOUND',
          message: 'Some items do not exist.',
        });
      }
    }

    const current = await this.knex<RulesRow>('warehouses')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first<Pick<RulesRow, 'allowed_items_mode'> | undefined>(
        'allowed_items_mode',
      );

    if (current?.allowed_items_mode === 'strict' && dto.item_ids.length === 0) {
      throw new UnprocessableEntityException({
        code: 'ALLOWED_ITEMS_EMPTY',
        message: 'The list cannot be empty while the mode is strict.',
      });
    }

    await this.knex.transaction(async (trx) => {
      await trx('whs_allowed_items')
        .withSchema(APP_SCHEMA)
        .where({ warehouse_id: id })
        .del();

      if (dto.item_ids.length > 0) {
        await trx('whs_allowed_items')
          .withSchema(APP_SCHEMA)
          .insert(
            dto.item_ids.map((itemId) => ({
              warehouse_id: id,
              item_id: itemId,
              created_by: user.claims.sub,
            })),
          );
      }
    });

    return this.listAllowedItems(id, user);
  }

  async removeAllowedItem(
    id: string,
    itemId: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    const warehouse = await this.findHead(id);

    this.assertPermission(
      user,
      'inv.warehouse.rules.manage',
      warehouse.branch_id,
    );

    await this.knex('whs_allowed_items')
      .withSchema(APP_SCHEMA)
      .where({ warehouse_id: id, item_id: itemId })
      .del();
  }

  /* ---------- occupancy ---------- */

  async occupancy(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<WarehouseOccupancy> {
    const row = await this.findRules(id);

    this.assertPermission(user, 'inv.warehouse.view', row.branch_id);

    const empty: WarehouseOccupancy = {
      warehouse_id: id,
      max_capacity: row.max_capacity,
      capacity_unit_id: row.capacity_unit_id,
      occupied: '0.0000',
      occupancy_percent: null,
      status: 'not_configured',
      items_counted: 0,
      items_not_convertible: 0,
    };

    if (row.max_capacity === null || row.capacity_unit_id === null) {
      return empty;
    }

    const balances = await this.knex
      .from(`${APP_SCHEMA}.inv_stock_movements as m`)
      .join(`${APP_SCHEMA}.inv_items as i`, 'i.id', 'm.item_id')
      .where('m.warehouse_id', id)
      .groupBy('m.item_id', 'i.base_uom_id')
      .havingRaw('SUM(m.qty_signed) > 0')
      .select<BalanceRow[]>(
        'm.item_id',
        'i.base_uom_id',
        this.knex.raw('SUM(m.qty_signed)::text AS qty'),
      );

    let occupied = new Decimal(0);
    let counted = 0;
    let notConvertible = 0;

    for (const balance of balances) {
      try {
        const converted = await this.uom.convert({
          item_id: balance.item_id,
          from_unit_id: balance.base_uom_id,
          to_unit_id: row.capacity_unit_id,
          qty: Number(balance.qty),
        });

        occupied = occupied.plus(converted.qty_converted);
        counted += 1;
      } catch {
        notConvertible += 1;
      }
    }

    const percent = occupied.div(row.max_capacity).times(100);

    return {
      ...empty,
      occupied: occupied.toFixed(4),
      occupancy_percent: percent.toFixed(2),
      status: percent.gte(100) ? 'full' : percent.gte(80) ? 'warning' : 'ok',
      items_counted: counted,
      items_not_convertible: notConvertible,
    };
  }

  /* ---------- access grants ---------- */

  async listGrants(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<WarehouseAccessGrant[]> {
    const warehouse = await this.findHead(id);

    this.assertPermission(
      user,
      'inv.warehouse.access.view',
      warehouse.branch_id,
    );

    return this.knex
      .from(`${APP_SCHEMA}.whs_access_grants as g`)
      .leftJoin(`${APP_SCHEMA}.sec_users as u`, 'u.id', 'g.user_id')
      .where('g.warehouse_id', id)
      .orderBy('g.created_at', 'asc')
      .select<WarehouseAccessGrant[]>(
        'g.id',
        'g.warehouse_id',
        'g.user_id',
        'u.username',
        'u.full_name',
        'g.access_level',
        'g.expires_at',
        'g.created_at',
      );
  }

  async createGrant(
    id: string,
    dto: CreateAccessGrantDto,
    user: AuthenticatedUserContext,
  ): Promise<WarehouseAccessGrant[]> {
    const warehouse = await this.findHead(id);

    this.assertPermission(
      user,
      'inv.warehouse.access.manage',
      warehouse.branch_id,
    );
    this.assertUsable(warehouse);

    const target = await this.knex('sec_users')
      .withSchema(APP_SCHEMA)
      .where({ id: dto.user_id })
      .first<{ id: string } | undefined>('id');

    if (!target) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User not found.',
      });
    }

    if (dto.expires_at && new Date(dto.expires_at) <= new Date()) {
      throw new UnprocessableEntityException({
        code: 'EXPIRY_IN_THE_PAST',
        message: 'expires_at must be in the future.',
      });
    }

    await this.knex('whs_access_grants')
      .withSchema(APP_SCHEMA)
      .insert({
        warehouse_id: id,
        user_id: dto.user_id,
        access_level: dto.access_level ?? 'operate',
        expires_at: dto.expires_at ?? null,
        created_by: user.claims.sub,
      })
      .onConflict(['warehouse_id', 'user_id'])
      .merge({
        access_level: dto.access_level ?? 'operate',
        expires_at: dto.expires_at ?? null,
      });

    return this.listGrants(id, user);
  }

  async removeGrant(
    id: string,
    grantId: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    const warehouse = await this.findHead(id);

    this.assertPermission(
      user,
      'inv.warehouse.access.manage',
      warehouse.branch_id,
    );

    const deleted = await this.knex('whs_access_grants')
      .withSchema(APP_SCHEMA)
      .where({ id: grantId, warehouse_id: id })
      .del();

    if (deleted === 0) {
      throw new NotFoundException({
        code: 'GRANT_NOT_FOUND',
        message: 'Access grant not found.',
      });
    }
  }

  /* ---------- helpers ---------- */

  private async findHead(id: string): Promise<WarehouseHead> {
    const row = await this.knex('warehouses')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first<WarehouseHead | undefined>(
        'id',
        'branch_id',
        'storage_kind',
        'is_system',
        'archived_at',
      );

    if (!row) {
      throw new NotFoundException({
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'Warehouse not found',
      });
    }

    return row;
  }

  private async findRules(id: string): Promise<RulesRow> {
    const row = await this.knex('warehouses')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first<RulesRow | undefined>(
        'id',
        'branch_id',
        'storage_kind',
        'is_system',
        'archived_at',
        'temp_min',
        'temp_max',
        'max_capacity',
        'capacity_unit_id',
        'allowed_items_mode',
        'allow_negative_stock',
      );

    if (!row) {
      throw new NotFoundException({
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'Warehouse not found',
      });
    }

    return row;
  }

  private toRules(row: RulesRow): WarehouseRules {
    return {
      warehouse_id: row.id,
      storage_kind: row.storage_kind,
      temp_min: row.temp_min,
      temp_max: row.temp_max,
      max_capacity: row.max_capacity,
      capacity_unit_id: row.capacity_unit_id,
      allowed_items_mode: row.allowed_items_mode,
      allow_negative_stock: row.allow_negative_stock,
    };
  }

  private assertUsable(warehouse: WarehouseHead): void {
    if (warehouse.is_system) {
      throw new UnprocessableEntityException({
        code: 'SYSTEM_WAREHOUSE_LOCKED',
        message: 'System warehouses are managed by the system only.',
      });
    }

    if (warehouse.archived_at) {
      throw new ConflictException({
        code: 'WAREHOUSE_ARCHIVED',
        message: 'This warehouse is archived.',
      });
    }
  }

  private assertPermission(
    user: AuthenticatedUserContext,
    code: string,
    branchId: string | null,
  ): void {
    if (
      !hasPermissionForBranch(user.authorization.assignments, code, branchId)
    ) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'PERMISSION_DENIED',
        message: `Permission '${code}' is required.`,
        required_permission: code,
      });
    }
  }
}
