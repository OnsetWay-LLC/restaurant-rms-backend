import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { randomUUID } from 'node:crypto';

import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { isForeignKeyViolation } from '../../../common/database/hard-delete';
import type { DeleteOutcome } from '../../../common/database/hard-delete';

import { DatabaseService } from '../../../database/database.service';

import { BranchesService } from '../../organization/branches/branches.service';

import { InstanceLimitsRepository } from '../../organization/entitlements/instance-limits.repository';

import { RestaurantService } from '../../organization/restaurant/restaurant.service';

import { WAREHOUSE_FROZEN_RECIPIENTS } from '../../notifications/notification-types';

import { NotificationsService } from '../../notifications/notifications.service';

import { SupplyLinksPolicyService } from '../warehouse-supply-links/supply-links-policy.service';

import { StockMovementsService } from '../stock-movements/stock-movements.service';

import { CreateWarehouseDto } from './dto/create-warehouse.dto';
import { UpdateWarehouseDto } from './dto/update-warehouse.dto';

import { WarehousesRepository } from './warehouses.repository';

import type { Warehouse } from './warehouses.types';

@Injectable()
export class WarehousesService {
  constructor(
    private readonly databaseService: DatabaseService,

    private readonly restaurantService: RestaurantService,

    private readonly branchesService: BranchesService,

    private readonly instanceLimitsRepository: InstanceLimitsRepository,

    private readonly warehousesRepository: WarehousesRepository,

    private readonly notifications: NotificationsService,

    private readonly supplyLinks: SupplyLinksPolicyService,

    private readonly stockMovements: StockMovementsService,
  ) {}

  async createWarehouse(
    createWarehouseDto: CreateWarehouseDto,
    currentUser: AuthenticatedUserContext,
  ): Promise<Warehouse> {
    const restaurant = await this.restaurantService.getProfile();

    /*
     * Parent warehouse cannot belong to branch.
     */
    if (
      createWarehouseDto.warehouse_type === 'parent' &&
      createWarehouseDto.branch_id
    ) {
      throw new UnprocessableEntityException({
        code: 'INVALID_WAREHOUSE_BRANCH_ASSIGNMENT',

        message: 'Parent warehouse cannot be assigned to a branch',
      });
    }

    /*
     * Child warehouse must belong to branch.
     */
    if (
      createWarehouseDto.warehouse_type === 'child' &&
      !createWarehouseDto.branch_id
    ) {
      throw new UnprocessableEntityException({
        code: 'INVALID_WAREHOUSE_BRANCH_ASSIGNMENT',

        message: 'Child warehouse must be assigned to a branch',
      });
    }

    /*
     * Authorization target:
     *
     * parent -> null -> tenant only
     * child  -> branch_id -> tenant OR matching branch
     */
    this.assertPermission(
      currentUser,
      'inv.warehouse.create',
      createWarehouseDto.branch_id ?? null,
    );

    /*
     * Verify child branch exists.
     */
    if (createWarehouseDto.branch_id) {
      await this.branchesService.getBranchById(createWarehouseDto.branch_id);
    }

    if (createWarehouseDto.relocation_warehouse_id) {
      await this.assertValidRelocationTarget(
        createWarehouseDto.relocation_warehouse_id,
        null,
      );
    }

    const knex = this.databaseService.getConnection();

    return knex.transaction(async (trx) => {
      const limits =
        await this.instanceLimitsRepository.findByRestaurantProfileIdForUpdate(
          restaurant.id,
          trx,
        );

      if (!limits) {
        throw new ServiceUnavailableException({
          code: 'INSTANCE_LIMITS_NOT_CONFIGURED',

          message: 'Instance limits are not configured',
        });
      }

      const currentWarehouseCount =
        await this.warehousesRepository.countByRestaurant(restaurant.id, trx);

      if (currentWarehouseCount >= limits.warehouses_limit) {
        throw new ForbiddenException({
          code: 'ENTITLEMENT_EXCEEDED',

          message: 'Warehouse limit has been reached',

          limit: limits.warehouses_limit,
        });
      }

      const existingWarehouse = await this.warehousesRepository.findByCode(
        restaurant.id,
        createWarehouseDto.code,
        trx,
      );

      if (existingWarehouse) {
        throw new ConflictException({
          code: 'WAREHOUSE_CODE_ALREADY_EXISTS',

          message: 'Warehouse code already exists',
        });
      }

      const created = await this.warehousesRepository.create(
        {
          id: randomUUID(),

          restaurant_profile_id: restaurant.id,

          branch_id: createWarehouseDto.branch_id ?? null,

          code: createWarehouseDto.code,

          name: createWarehouseDto.name,

          warehouse_type: createWarehouseDto.warehouse_type,

          storage_kind: createWarehouseDto.storage_kind ?? 'general',

          costing_method:
            createWarehouseDto.costing_method ?? 'weighted_average',

          status: 'active',

          is_active: true,

          frozen_at: null,

          frozen_reason: null,

          frozen_by: null,

          relocation_warehouse_id:
            createWarehouseDto.relocation_warehouse_id ?? null,
        },
        trx,
      );

      /*
       * Pending_Changes D2 — automatic mode links the new warehouse.
       */
      await this.supplyLinks.syncIfAutomatic(trx);

      return created;
    });
  }

  /*
   * Pending_Changes E2 — scoped list: a branch user sees the
   * warehouses of their branches; ?branch_id= narrows to one branch.
   */
  async getAllWarehouses(
    scope: DataScope,
    filters: {
      branch_id?: string;
      warehouse_type?: string;
      include_system?: boolean;
      status?: 'active' | 'archived' | 'all';
    },
  ): Promise<Warehouse[]> {
    const restaurant = await this.restaurantService.getProfile();

    if (filters.branch_id) {
      assertBranchInScope(scope, filters.branch_id);
    }

    const rows = await this.warehousesRepository.findAll(restaurant.id, {
      scope,
      ...filters,
    });

    return rows.map((row) => this.withIsStore(row));
  }

  /*
   * Pending_Changes A — DELETE /inventory/warehouses/:id.
   * Unused → deleted (with its shelves and links); has history →
   * archived (hidden, its shelves archived, its links removed).
   * Not allowed: system warehouses, stock left, open transfers / counts.
   */
  async deleteWarehouse(
    id: string,
    currentUser: AuthenticatedUserContext,
  ): Promise<DeleteOutcome> {
    const warehouse = await this.findWarehouseOrThrow(id);

    this.assertNotSystem(warehouse);

    this.assertPermission(
      currentUser,
      'inv.warehouse.update',
      warehouse.branch_id,
    );

    if (warehouse.archived_at) {
      return { archived: true };
    }

    const hasStock = await this.warehousesRepository.hasStock(id);

    if (hasStock && warehouse.warehouse_type === 'store') {
      throw new ConflictException({
        code: 'STORE_HAS_STOCK',
        message:
          'The branch store still has stock. Transfer or adjust it to zero first.',
      });
    }

    if (hasStock && !warehouse.relocation_warehouse_id) {
      throw new ConflictException({
        code: 'WAREHOUSE_HAS_STOCK',
        message:
          'The warehouse still has stock. Set a relocation warehouse in' +
          ' its settings, or transfer/adjust it to zero first.',
      });
    }

    let relocationTarget: Warehouse | null = null;

    if (hasStock && warehouse.relocation_warehouse_id) {
      relocationTarget = await this.findWarehouseOrThrow(
        warehouse.relocation_warehouse_id,
      );

      if (relocationTarget.archived_at) {
        throw new ConflictException({
          code: 'RELOCATION_WAREHOUSE_ARCHIVED',
          message:
            'The configured relocation warehouse is archived. Choose' +
            ' another one first.',
        });
      }
    }

    if (await this.warehousesRepository.hasOpenTransfers(id)) {
      throw new ConflictException({
        code: 'WAREHOUSE_HAS_OPEN_TRANSFERS',
        message:
          'The warehouse has open transfers. Finish or cancel them first.',
      });
    }

    if (await this.warehousesRepository.hasOpenCount(id)) {
      throw new ConflictException({
        code: 'WAREHOUSE_HAS_OPEN_COUNT',
        message: 'A stock count is open on this warehouse.',
      });
    }

    const knex = this.databaseService.getConnection();

    return knex.transaction(async (trx) => {
      if (hasStock && relocationTarget) {
        await this.relocateStock(
          trx,
          warehouse,
          relocationTarget,
          currentUser.claims.sub,
        );
      }

      let deleted = true;

      try {
        await trx.transaction(async (savepoint) => {
          await this.warehousesRepository.deleteWithShelves(savepoint, id);
        });
      } catch (error) {
        if (!isForeignKeyViolation(error)) {
          throw error;
        }

        deleted = false;
      }

      if (!deleted) {
        await this.supplyLinks.removeWarehouseLinks(trx, id);
        await this.warehousesRepository.archive(trx, id);
      }

      await this.supplyLinks.syncIfAutomatic(trx);

      return deleted ? { deleted: true as const } : { archived: true as const };
    });
  }

  /*
   * POST /inventory/warehouses/:id/restore — an archived warehouse comes
   * back (active) with the shelves archived with it. Supply links are
   * re-created in automatic mode; in manual mode they are added again
   * by hand. Counts toward the warehouse limit.
   */
  async restoreWarehouse(
    id: string,
    currentUser: AuthenticatedUserContext,
  ): Promise<Warehouse> {
    const warehouse = await this.findWarehouseOrThrow(id);

    this.assertPermission(
      currentUser,
      'inv.warehouse.update',
      warehouse.branch_id,
    );

    if (!warehouse.archived_at) {
      throw new ConflictException({
        code: 'WAREHOUSE_NOT_ARCHIVED',
        message: 'The warehouse is not archived.',
      });
    }

    if (warehouse.branch_id) {
      const branch = await this.branchesService.getBranchById(
        warehouse.branch_id,
      );

      if ((branch as { archived_at?: Date | null }).archived_at) {
        throw new ConflictException({
          code: 'BRANCH_ARCHIVED',
          message: 'Restore the branch of this warehouse first.',
        });
      }
    }

    const restaurant = await this.restaurantService.getProfile();
    const archivedAt = warehouse.archived_at;

    await this.databaseService.getConnection().transaction(async (trx) => {
      const limits =
        await this.instanceLimitsRepository.findByRestaurantProfileIdForUpdate(
          restaurant.id,
          trx,
        );

      if (
        limits &&
        (await this.warehousesRepository.countByRestaurant(
          restaurant.id,
          trx,
        )) >= limits.warehouses_limit
      ) {
        throw new ForbiddenException({
          code: 'ENTITLEMENT_EXCEEDED',
          message: 'Warehouse limit has been reached',
          limit: limits.warehouses_limit,
        });
      }

      await this.warehousesRepository.restore(trx, id, archivedAt);
      await this.supplyLinks.syncIfAutomatic(trx);
    });

    return this.findWarehouseOrThrow(id);
  }

  async getWarehouseById(
    id: string,
    currentUser: AuthenticatedUserContext,
  ): Promise<Warehouse> {
    const warehouse = await this.findWarehouseOrThrow(id);

    this.assertPermission(
      currentUser,
      'inv.warehouse.view',
      warehouse.branch_id,
    );

    return this.withIsStore(warehouse);
  }
  private withIsStore(warehouse: Warehouse): Warehouse {
    return { ...warehouse, is_store: warehouse.warehouse_type === 'store' };
  }

  async getWarehouseByIdInternal(id: string): Promise<Warehouse> {
    return this.findWarehouseOrThrow(id);
  }
  async updateWarehouse(
    id: string,
    updateWarehouseDto: UpdateWarehouseDto,
    currentUser: AuthenticatedUserContext,
  ): Promise<Warehouse> {
    const warehouse = await this.findWarehouseOrThrow(id);

    this.assertNotSystem(warehouse);
    this.assertNotArchived(warehouse);

    this.assertPermission(
      currentUser,
      'inv.warehouse.update',
      warehouse.branch_id,
    );

    if (updateWarehouseDto.code && updateWarehouseDto.code !== warehouse.code) {
      const duplicate = await this.warehousesRepository.findByCode(
        warehouse.restaurant_profile_id,
        updateWarehouseDto.code,
      );

      if (duplicate) {
        throw new ConflictException({
          code: 'WAREHOUSE_CODE_ALREADY_EXISTS',

          message: 'Warehouse code already exists',
        });
      }
    }

    if (updateWarehouseDto.relocation_warehouse_id) {
      await this.assertValidRelocationTarget(
        updateWarehouseDto.relocation_warehouse_id,
        warehouse.id,
      );
    }

    const updatedWarehouse = await this.warehousesRepository.update(id, {
      ...updateWarehouseDto,

      updated_at: new Date(),
    });

    if (!updatedWarehouse) {
      throw new NotFoundException({
        code: 'WAREHOUSE_NOT_FOUND',

        message: 'Warehouse not found',
      });
    }

    return updatedWarehouse;
  }

  async freezeWarehouse(
    id: string,
    reason: string,
    currentUser: AuthenticatedUserContext,
  ): Promise<Warehouse> {
    const warehouse = await this.findWarehouseOrThrow(id);

    this.assertNotSystem(warehouse);
    this.assertNotArchived(warehouse);

    this.assertPermission(
      currentUser,
      'inv.warehouse.freeze',
      warehouse.branch_id,
    );

    if (
      warehouse.warehouse_type === 'store' &&
      (await this.warehousesRepository.hasStock(id))
    ) {
      throw new ConflictException({
        code: 'STORE_HAS_STOCK',
        message: 'The branch store still has stock and cannot be frozen.',
      });
    }

    if (warehouse.status === 'frozen') {
      throw new ConflictException({
        code: 'WAREHOUSE_ALREADY_FROZEN',

        message: 'Warehouse is already frozen',
      });
    }

    const updatedWarehouse = await this.warehousesRepository.freeze(
      id,
      reason,
      currentUser.claims.sub,
    );

    if (!updatedWarehouse) {
      throw new Error('Warehouse could not be frozen');
    }

    await this.notifications.notifySafe({
      type: 'inventory.warehouse_frozen',
      params: {
        warehouse_name: warehouse.name,
        warehouse_code: warehouse.code,
        source: 'manual',
        reason,
      },
      entity: { kind: 'warehouse', id: warehouse.id, label: warehouse.name },
      branchId: warehouse.branch_id,
      actorUserId: currentUser.claims.sub,
      recipients: {
        permissions: WAREHOUSE_FROZEN_RECIPIENTS.map((code) => ({
          code,
          branchId: warehouse.branch_id,
        })),
      },
    });

    return updatedWarehouse;
  }

  async unfreezeWarehouse(
    id: string,
    currentUser: AuthenticatedUserContext,
  ): Promise<Warehouse> {
    const warehouse = await this.findWarehouseOrThrow(id);

    this.assertNotSystem(warehouse);

    this.assertPermission(
      currentUser,
      'inv.warehouse.freeze',
      warehouse.branch_id,
    );

    if (warehouse.status !== 'frozen') {
      throw new ConflictException({
        code: 'WAREHOUSE_NOT_FROZEN',

        message: 'Warehouse is not frozen',
      });
    }

    /*
     * FR-INV-007 — the freeze of a full count ends with the count
     * (approve / cancel).
     */
    if (await this.warehousesRepository.hasOpenFullCount(id)) {
      throw new ConflictException({
        code: 'WAREHOUSE_HAS_OPEN_COUNT',
        message:
          'A full stock count is open on this warehouse. Approve or cancel it.',
      });
    }

    const updatedWarehouse = await this.warehousesRepository.unfreeze(id);

    if (!updatedWarehouse) {
      throw new Error('Warehouse could not be unfrozen');
    }

    return updatedWarehouse;
  }

  /*
   * Checklist item #1 — the relocation target: must exist, must not
   * be the warehouse itself, and must not be archived. Any other
   * warehouse (including a system one, e.g. scrap) is a valid
   * destination — that is the owner's call, not ours.
   */
  private async assertValidRelocationTarget(
    relocationWarehouseId: string,
    ownId: string | null,
  ): Promise<void> {
    if (relocationWarehouseId === ownId) {
      throw new UnprocessableEntityException({
        code: 'RELOCATION_WAREHOUSE_IS_SELF',
        message: 'A warehouse cannot relocate stock to itself.',
      });
    }

    const target = await this.warehousesRepository.findById(
      relocationWarehouseId,
    );

    if (!target) {
      throw new NotFoundException({
        code: 'RELOCATION_WAREHOUSE_NOT_FOUND',
        message: 'Relocation warehouse not found.',
      });
    }

    if (target.archived_at) {
      throw new ConflictException({
        code: 'RELOCATION_WAREHOUSE_ARCHIVED',
        message: 'The relocation warehouse is archived.',
      });
    }
  }

  /*
   * Checklist item #1 — move every item still on hand in `from` to
   * `to` (FEFO over batches and shelves), inside the caller's
   * transaction, right before `from` is archived. The source may be
   * frozen (it usually is, ahead of being retired) — that is exactly
   * what this move is for, so the freeze does not block it.
   */
  private async relocateStock(
    trx: Knex.Transaction,
    from: Warehouse,
    to: Warehouse,
    actorUserId: string,
  ): Promise<void> {
    const balances = await this.warehousesRepository.nonZeroBalances(
      from.id,
      trx,
    );

    const relocationRefId = randomUUID();

    for (const balance of balances) {
      const qty = new Decimal(balance.qty);

      if (!qty.gt(0)) {
        continue;
      }

      await this.stockMovements.postInternalTransfer(
        trx,
        {
          item_id: balance.item_id,
          from_warehouse_id: from.id,
          to_warehouse_id: to.id,
          to_location_id: null,
          qty: qty.toFixed(4),
          source_type: 'warehouse_archive_relocation',
          source_ref_id: relocationRefId,
          reason: `Archiving ${from.code} — stock moved to ${to.code}`,
        },
        actorUserId,
        { allowFrozenWarehouse: true },
      );
    }
  }

  /*
   * Internal resource lookup.
   *
   * Important:
   * this function ONLY loads and validates ownership.
   * It does not authorize.
   */
  private async findWarehouseOrThrow(id: string): Promise<Warehouse> {
    const restaurant = await this.restaurantService.getProfile();

    const warehouse = await this.warehousesRepository.findById(id);

    if (!warehouse || warehouse.restaurant_profile_id !== restaurant.id) {
      throw new NotFoundException({
        code: 'WAREHOUSE_NOT_FOUND',

        message: 'Warehouse not found',
      });
    }

    return warehouse;
  }

  /*
   * Resource-level authorization.
   *
   * branchId === null
   *   -> parent warehouse
   *   -> tenant authority required
   *
   * branchId !== null
   *   -> child warehouse
   *   -> tenant OR matching branch authority
   */
  private assertPermission(
    currentUser: AuthenticatedUserContext,
    permissionCode: string,
    branchId: string | null,
  ): void {
    const applicableAssignments = currentUser.authorization.assignments.filter(
      (assignment) => {
        /*
         * Tenant assignment applies everywhere.
         */
        if (assignment.scope_type === 'tenant') {
          return true;
        }

        /*
         * Parent warehouse has no branch.
         *
         * Therefore branch-scoped role cannot manage it.
         */
        if (branchId === null) {
          return false;
        }

        /*
         * Child warehouse.
         *
         * Only matching branch assignment applies.
         */
        if (assignment.scope_type === 'branch') {
          return assignment.branch_id === branchId;
        }

        /*
         * Station is narrower than warehouse/branch scope,
         * so station assignment does not authorize warehouse operations.
         */
        return false;
      },
    );

    const grants = applicableAssignments
      .flatMap((assignment) => assignment.permissions)
      .filter((permission) => permission.code === permissionCode);

    /*
     * DENY always wins.
     */
    const hasDeny = grants.some((grant) => grant.effect === 'deny');

    if (hasDeny) {
      throw this.permissionDenied(permissionCode);
    }

    /*
     * At least one ALLOW is required.
     */
    const hasAllow = grants.some((grant) => grant.effect === 'allow');

    if (!hasAllow) {
      throw this.permissionDenied(permissionCode);
    }
  }

  /*
   * FR-WHS-010 / 011 — the in-transit and scrap warehouses are managed
   * by the system only.
   */
  private assertNotArchived(warehouse: Warehouse): void {
    if (warehouse.archived_at) {
      throw new ConflictException({
        code: 'WAREHOUSE_ARCHIVED',
        message: 'This warehouse is archived.',
      });
    }
  }

  private assertNotSystem(warehouse: Warehouse): void {
    if (warehouse.is_system) {
      throw new ConflictException({
        code: 'SYSTEM_WAREHOUSE_LOCKED',
        message: 'System warehouses cannot be changed.',
      });
    }
  }

  private permissionDenied(permissionCode: string): ForbiddenException {
    return new ForbiddenException({
      statusCode: 403,

      code: 'PERMISSION_DENIED',

      message: `Permission '${permissionCode}' is required.`,
      required_permission: permissionCode,
    });
  }
}
