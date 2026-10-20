import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import {
  assertBranchInScope,
  isBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { tryHardDelete } from '../../../common/database/hard-delete';
import type { DeleteOutcome } from '../../../common/database/hard-delete';

import type { CreateLocationDto } from './dto/create-location.dto';
import type { LocationBalancesQueryDto } from './dto/location-balances-query.dto';
import type { SetDefaultLocationDto } from './dto/set-default-location.dto';
import type { UpdateLocationDto } from './dto/update-location.dto';

import { LocationsRepository } from './locations.repository';

import type {
  ItemDefaultLocationView,
  LocationBalanceRow,
  LocationWarehouseRow,
  WarehouseLocation,
  WarehouseLocationView,
} from './locations.types';

function hasPostgresCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

/*
 * WHS — shelves inside a warehouse (project decision: mandatory; every
 * movement is on a shelf). Extension of FR-INV-012.
 */
@Injectable()
export class LocationsService {
  constructor(private readonly locationsRepository: LocationsRepository) {}

  async listLocations(
    warehouseId: string,
    includeInactive: boolean,
    scope: DataScope,
  ): Promise<WarehouseLocationView[]> {
    await this.getWarehouse(warehouseId, scope);

    return this.locationsRepository.findByWarehouse(
      warehouseId,
      includeInactive,
    );
  }

  async createLocation(
    warehouseId: string,
    dto: CreateLocationDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<WarehouseLocation> {
    const warehouse = await this.getWarehouse(warehouseId, scope);

    this.assertNotSystem(warehouse);

    const code = dto.code.trim().toUpperCase();

    if (await this.locationsRepository.findByCode(warehouse.id, code)) {
      throw this.duplicateCode();
    }

    try {
      return await this.locationsRepository.insert({
        warehouse_id: warehouse.id,
        code,
        name: dto.name.trim(),
        created_by: actorUserId,
      });
    } catch (error) {
      if (hasPostgresCode(error, '23505')) {
        throw this.duplicateCode();
      }

      throw error;
    }
  }

  async updateLocation(
    id: string,
    dto: UpdateLocationDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<WarehouseLocation> {
    const current = await this.locationsRepository.findById(id);

    if (!current) {
      throw this.locationNotFound();
    }

    const warehouse = await this.getWarehouse(current.warehouse_id, scope);

    this.assertNotSystem(warehouse);

    try {
      return await this.locationsRepository.transaction(async (trx) => {
        const location = await this.locationsRepository.lockById(trx, id);

        if (!location) {
          throw this.locationNotFound();
        }

        if (location.archived_at) {
          throw new ConflictException({
            code: 'LOCATION_ARCHIVED',
            message: 'This shelf is archived.',
          });
        }

        const changes: Record<string, unknown> = {};

        if (dto.code !== undefined) {
          const code = dto.code.trim().toUpperCase();

          if (code !== location.code) {
            changes.code = code;
          }
        }

        if (dto.name !== undefined && dto.name.trim() !== location.name) {
          changes.name = dto.name.trim();
        }

        if (
          dto.is_active !== undefined &&
          dto.is_active !== location.is_active
        ) {
          if (!dto.is_active) {
            const qty = new Decimal(
              await this.locationsRepository.sumAtLocation(trx, id),
            );

            if (!qty.isZero()) {
              throw new ConflictException({
                code: 'LOCATION_HAS_STOCK',
                message: 'Move the stock to another shelf first.',
                qty_on_hand: qty.toFixed(4),
              });
            }

            await this.locationsRepository.deleteDefaultsOfLocation(trx, id);
          }

          changes.is_active = dto.is_active;
        }

        if (Object.keys(changes).length === 0) {
          throw new BadRequestException({
            code: 'NOTHING_TO_UPDATE',
            message: 'No changes were provided.',
          });
        }

        return this.locationsRepository.update(trx, id, {
          ...changes,
          updated_at: trx.fn.now(),
          updated_by: actorUserId,
        });
      });
    } catch (error) {
      if (hasPostgresCode(error, '23505')) {
        throw this.duplicateCode();
      }

      throw error;
    }
  }

  /*
   * Pending_Changes A — DELETE /inventory/locations/:id.
   * Empty shelf only. Never used → deleted; has movements / counts →
   * archived (hidden, no longer a default shelf).
   */
  async deleteLocation(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<DeleteOutcome> {
    const current = await this.locationsRepository.findById(id);

    if (!current) {
      throw this.locationNotFound();
    }

    const warehouse = await this.getWarehouse(current.warehouse_id, scope);

    this.assertNotSystem(warehouse);

    if (current.archived_at) {
      return { archived: true };
    }

    return this.locationsRepository.transaction(async (trx) => {
      const location = await this.locationsRepository.lockById(trx, id);

      if (!location) {
        throw this.locationNotFound();
      }

      const qty = new Decimal(
        await this.locationsRepository.sumAtLocation(trx, id),
      );

      if (!qty.isZero()) {
        throw new ConflictException({
          code: 'LOCATION_HAS_STOCK',
          message: 'Move the stock to another shelf first.',
          qty_on_hand: qty.toFixed(4),
        });
      }

      await this.locationsRepository.deleteDefaultsOfLocation(trx, id);

      if (await tryHardDelete(trx, 'whs_locations', id)) {
        return { deleted: true as const };
      }

      await this.locationsRepository.update(trx, id, {
        archived_at: trx.fn.now(),
        is_active: false,
        updated_at: trx.fn.now(),
        updated_by: actorUserId,
      });

      return { archived: true as const };
    });
  }

  /*
   * Default shelves of an item, limited to the warehouses in scope.
   */
  async getItemDefaults(
    itemId: string,
    scope: DataScope,
  ): Promise<ItemDefaultLocationView[]> {
    await this.getItem(itemId);

    const rows = await this.locationsRepository.findItemDefaults(itemId);

    return rows.filter((row) => isBranchInScope(scope, row.branch_id));
  }

  async setItemDefault(
    itemId: string,
    dto: SetDefaultLocationDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<ItemDefaultLocationView[]> {
    await this.getItem(itemId);

    const warehouse = await this.getWarehouse(dto.warehouse_id, scope);

    this.assertNotSystem(warehouse);

    const location = await this.locationsRepository.findById(dto.location_id);

    if (!location || location.warehouse_id !== warehouse.id) {
      throw new UnprocessableEntityException({
        code: 'LOCATION_NOT_IN_WAREHOUSE',
        message: 'This shelf does not belong to the warehouse.',
      });
    }

    if (!location.is_active) {
      throw new UnprocessableEntityException({
        code: 'LOCATION_INACTIVE',
        message: 'This shelf is inactive.',
      });
    }

    await this.locationsRepository.upsertDefault(
      itemId,
      warehouse.id,
      location.id,
      actorUserId,
    );

    return this.getItemDefaults(itemId, scope);
  }

  async deleteItemDefault(
    itemId: string,
    warehouseId: string,
    scope: DataScope,
  ): Promise<void> {
    await this.getWarehouse(warehouseId, scope);

    const deleted = await this.locationsRepository.deleteDefault(
      itemId,
      warehouseId,
    );

    if (deleted === 0) {
      throw new NotFoundException({
        code: 'DEFAULT_LOCATION_NOT_FOUND',
        message: 'This item has no default shelf in this warehouse.',
      });
    }
  }

  async getLocationBalances(
    query: LocationBalancesQueryDto,
    scope: DataScope,
  ): Promise<LocationBalanceRow[]> {
    await this.getWarehouse(query.warehouse_id, scope);

    return this.locationsRepository.findLocationBalances(query);
  }

  private async getWarehouse(
    id: string,
    scope: DataScope,
  ): Promise<LocationWarehouseRow> {
    const warehouse = await this.locationsRepository.findWarehouse(id);

    if (!warehouse) {
      throw new NotFoundException({
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'Warehouse not found',
      });
    }

    assertBranchInScope(scope, warehouse.branch_id);

    return warehouse;
  }

  private async getItem(id: string): Promise<void> {
    const item = await this.locationsRepository.findItem(id);

    if (!item) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Item was not found.',
      });
    }
  }

  private assertNotSystem(warehouse: LocationWarehouseRow): void {
    if (warehouse.is_system) {
      throw new ConflictException({
        code: 'SYSTEM_WAREHOUSE_LOCKED',
        message: 'System warehouses cannot be changed.',
      });
    }
  }

  private duplicateCode(): ConflictException {
    return new ConflictException({
      code: 'LOCATION_CODE_DUPLICATE',
      message: 'A shelf with this code already exists in this warehouse.',
    });
  }

  private locationNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'LOCATION_NOT_FOUND',
      message: 'Shelf was not found.',
    });
  }
}
