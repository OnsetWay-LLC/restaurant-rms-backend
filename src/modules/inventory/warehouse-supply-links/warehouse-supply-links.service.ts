import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { randomUUID } from 'node:crypto';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DeleteOutcome } from '../../../common/database/hard-delete';

import { WarehousesService } from '../warehouses/warehouses.service';
import type { Warehouse } from '../warehouses/warehouses.types';

import type { CreateWarehouseSupplyLinkDto } from './dto/create-warehouse-supply-link.dto';
import type { ListWarehouseSupplyLinksQueryDto } from './dto/list-warehouse-supply-links-query.dto';
import type { SupplyLinkModeDto } from './dto/supply-link-mode.dto';
import type { UpdateWarehouseSupplyLinkDto } from './dto/update-warehouse-supply-link.dto';

import { SupplyLinksPolicyService } from './supply-links-policy.service';
import type { SupplyLinkMode } from './supply-links-policy.service';
import { WarehouseSupplyLinksRepository } from './warehouse-supply-links.repository';
import type {
  LinkedWarehouseOption,
  WarehouseSupplyLinkView,
} from './warehouse-supply-links.types';

@Injectable()
export class WarehouseSupplyLinksService {
  constructor(
    private readonly warehousesService: WarehousesService,

    private readonly warehouseSupplyLinksRepository: WarehouseSupplyLinksRepository,

    private readonly policy: SupplyLinksPolicyService,
  ) {}

  /*
   * D3 / D5 / D6 / D7 — an owner link (origin = 'manual').
   */
  async createSupplyLink(
    dto: CreateWarehouseSupplyLinkDto,
    currentUser: AuthenticatedUserContext,
  ): Promise<WarehouseSupplyLinkView> {
    const sourceType = dto.source_type ?? 'warehouse';

    const target = await this.getUsableWarehouse(dto.target_warehouse_id);

    let sourceWarehouse: Warehouse | null = null;
    let sourceSupplierId: string | null = null;

    if (sourceType === 'warehouse') {
      if (dto.source_warehouse_id === dto.target_warehouse_id) {
        throw new UnprocessableEntityException({
          code: 'WAREHOUSE_SUPPLY_SELF_LINK_NOT_ALLOWED',
          message: 'A warehouse cannot supply itself',
        });
      }

      sourceWarehouse = await this.getUsableWarehouse(
        dto.source_warehouse_id as string,
      );
    } else {
      if (dto.source_warehouse_id) {
        throw new UnprocessableEntityException({
          code: 'SUPPLIER_LINK_HAS_NO_SOURCE_WAREHOUSE',
          message: 'A supplier link has no source warehouse.',
        });
      }

      sourceSupplierId = dto.source_supplier_id ?? null;

      if (sourceSupplierId) {
        const supplier =
          await this.warehouseSupplyLinksRepository.findSupplier(
            sourceSupplierId,
          );

        if (!supplier || supplier.archived_at) {
          throw new UnprocessableEntityException({
            code: 'SUPPLIER_NOT_FOUND',
            message: 'Supplier was not found.',
          });
        }
      }
    }

    this.assertSupplyLinkPermission(
      currentUser,
      'inv.warehouse_supply_link.create',
      sourceWarehouse?.branch_id ?? null,
      target.branch_id,
    );

    const record = {
      source_type: sourceType,
      source_warehouse_id: sourceWarehouse?.id ?? null,
      source_supplier_id: sourceSupplierId,
      target_warehouse_id: target.id,
    } as const;

    const existing =
      await this.warehouseSupplyLinksRepository.findDuplicate(record);

    if (existing) {
      throw new ConflictException({
        code: 'WAREHOUSE_SUPPLY_LINK_ALREADY_EXISTS',
        message: 'Warehouse supply link already exists',
        link_id: existing.id,
        is_active: existing.is_active,
      });
    }

    const id = randomUUID();

    await this.warehouseSupplyLinksRepository.create({
      id,
      ...record,
      priority: dto.priority ?? 1,
      is_active: true,
      origin: 'manual',
      created_by: currentUser.claims.sub,
    });

    return this.getViewOrThrow(id);
  }

  async getAllSupplyLinks(
    query: ListWarehouseSupplyLinksQueryDto,
    currentUser: AuthenticatedUserContext,
  ): Promise<WarehouseSupplyLinkView[]> {
    const rows = await this.warehouseSupplyLinksRepository.findAll(query);

    return rows.filter((row) =>
      this.canAccessSupplyLink(
        currentUser,
        'inv.warehouse_supply_link.view',
        row.source_branch_id,
        row.target_branch_id,
      ),
    );
  }

  async getSupplyLinkById(
    id: string,
    currentUser: AuthenticatedUserContext,
  ): Promise<WarehouseSupplyLinkView> {
    const link = await this.getViewOrThrow(id);

    this.assertSupplyLinkPermission(
      currentUser,
      'inv.warehouse_supply_link.view',
      link.source_branch_id,
      link.target_branch_id,
    );

    return link;
  }

  /*
   * D3 — priority / active. Editing an automatic link keeps it
   * automatic; an inactive automatic link is not re-created by the sync.
   */
  async updateSupplyLink(
    id: string,
    dto: UpdateWarehouseSupplyLinkDto,
    currentUser: AuthenticatedUserContext,
  ): Promise<WarehouseSupplyLinkView> {
    const link = await this.getViewOrThrow(id);

    this.assertSupplyLinkPermission(
      currentUser,
      'inv.warehouse_supply_link.create',
      link.source_branch_id,
      link.target_branch_id,
    );

    if (dto.priority === undefined && dto.is_active === undefined) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'No changes were provided.',
      });
    }

    await this.warehouseSupplyLinksRepository.update(id, {
      ...(dto.priority !== undefined ? { priority: dto.priority } : {}),
      ...(dto.is_active !== undefined ? { is_active: dto.is_active } : {}),
      updated_by: currentUser.claims.sub,
    });

    return this.getViewOrThrow(id);
  }

  /*
   * D8 — open transfers are not affected (the link is checked when a
   * transfer is created). In automatic mode an automatic link is kept
   * inactive ({ archived: true }) so the sync does not bring it back.
   */
  async deleteSupplyLink(
    id: string,
    currentUser: AuthenticatedUserContext,
  ): Promise<DeleteOutcome> {
    const link = await this.getViewOrThrow(id);

    this.assertSupplyLinkPermission(
      currentUser,
      'inv.warehouse_supply_link.create',
      link.source_branch_id,
      link.target_branch_id,
    );

    const mode = await this.policy.getMode();

    if (link.origin === 'auto' && mode === 'automatic') {
      await this.warehouseSupplyLinksRepository.update(id, {
        is_active: false,
        updated_by: currentUser.claims.sub,
      });

      return { archived: true };
    }

    await this.warehouseSupplyLinksRepository.delete(id);

    return { deleted: true };
  }

  async getMode(): Promise<{ mode: SupplyLinkMode }> {
    return { mode: await this.policy.getMode() };
  }

  /*
   * D1 / D4 — automatic ↔ manual.
   */
  async setMode(
    dto: SupplyLinkModeDto,
    actorUserId: string,
  ): Promise<{ mode: SupplyLinkMode; removed_auto_links: number }> {
    let removed = 0;

    await this.warehouseSupplyLinksRepository.transaction(async (trx) => {
      await this.warehouseSupplyLinksRepository.setMode(
        trx,
        dto.mode,
        actorUserId,
      );

      if (dto.mode === 'automatic') {
        await this.policy.sync(trx);
        return;
      }

      if (dto.remove_auto_links === true) {
        removed =
          await this.warehouseSupplyLinksRepository.deleteAutoLinks(trx);
      }
    });

    return { mode: dto.mode, removed_auto_links: removed };
  }

  /*
   * D9 — transfer screen: where may this warehouse send to.
   */
  getLinkedTargets(
    sourceWarehouseId: string,
  ): Promise<LinkedWarehouseOption[]> {
    return this.warehouseSupplyLinksRepository.linkedWarehouses(
      'targets',
      sourceWarehouseId,
    );
  }

  /*
   * D9 — transfer screen (reverse): who may send to this warehouse.
   */
  getLinkedSources(
    targetWarehouseId: string,
  ): Promise<LinkedWarehouseOption[]> {
    return this.warehouseSupplyLinksRepository.linkedWarehouses(
      'sources',
      targetWarehouseId,
    );
  }

  /*
   * D9 / E1 — receipt screen: warehouses that may receive from this
   * supplier.
   */
  getSupplierTargets(supplierId: string): Promise<LinkedWarehouseOption[]> {
    return this.warehouseSupplyLinksRepository.supplierTargets(supplierId);
  }

  /*
   * ---------------------------------------------------------
   * Helpers
   * ---------------------------------------------------------
   */

  private async getViewOrThrow(id: string): Promise<WarehouseSupplyLinkView> {
    const link = await this.warehouseSupplyLinksRepository.findView(id);

    if (!link) {
      throw new NotFoundException({
        code: 'WAREHOUSE_SUPPLY_LINK_NOT_FOUND',
        message: 'Warehouse supply link not found',
      });
    }

    return link;
  }

  private async getUsableWarehouse(id: string): Promise<Warehouse> {
    const warehouse = await this.warehousesService.getWarehouseByIdInternal(id);

    if (warehouse.is_system) {
      throw new UnprocessableEntityException({
        code: 'SYSTEM_WAREHOUSE_LOCKED',
        message: 'System warehouses cannot have supply links.',
      });
    }

    if (warehouse.archived_at) {
      throw new UnprocessableEntityException({
        code: 'WAREHOUSE_ARCHIVED',
        message: 'This warehouse is archived.',
      });
    }

    return warehouse;
  }

  private assertSupplyLinkPermission(
    currentUser: AuthenticatedUserContext,
    permissionCode: string,
    sourceBranchId: string | null,
    targetBranchId: string | null,
  ): void {
    const allowed = this.canAccessSupplyLink(
      currentUser,
      permissionCode,
      sourceBranchId,
      targetBranchId,
    );

    if (!allowed) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'PERMISSION_DENIED',
        message: `Permission '${permissionCode}' is required.`,
        required_permission: permissionCode,
      });
    }
  }

  /*
   * Parent warehouses and suppliers have no branch: a link that only
   * touches them is a restaurant-wide (tenant) operation; otherwise the
   * user needs the permission on every branch involved.
   */
  private canAccessSupplyLink(
    currentUser: AuthenticatedUserContext,
    permissionCode: string,
    sourceBranchId: string | null,
    targetBranchId: string | null,
  ): boolean {
    const branchIds = Array.from(
      new Set(
        [sourceBranchId, targetBranchId].filter(
          (branchId): branchId is string => typeof branchId === 'string',
        ),
      ),
    );

    if (branchIds.length === 0) {
      return this.hasTenantPermission(currentUser, permissionCode);
    }

    return branchIds.every((branchId) =>
      this.hasBranchPermission(currentUser, permissionCode, branchId),
    );
  }

  private hasTenantPermission(
    currentUser: AuthenticatedUserContext,
    permissionCode: string,
  ): boolean {
    const applicableAssignments = currentUser.authorization.assignments.filter(
      (assignment) => assignment.scope_type === 'tenant',
    );

    return this.evaluatePermission(applicableAssignments, permissionCode);
  }

  private hasBranchPermission(
    currentUser: AuthenticatedUserContext,
    permissionCode: string,
    branchId: string,
  ): boolean {
    const applicableAssignments = currentUser.authorization.assignments.filter(
      (assignment) => {
        if (assignment.scope_type === 'tenant') {
          return true;
        }

        if (assignment.scope_type === 'branch') {
          return assignment.branch_id === branchId;
        }

        return false;
      },
    );

    return this.evaluatePermission(applicableAssignments, permissionCode);
  }

  private evaluatePermission(
    assignments: AuthenticatedUserContext['authorization']['assignments'],
    permissionCode: string,
  ): boolean {
    const grants = assignments
      .flatMap((assignment) => assignment.permissions)
      .filter((permission) => permission.code === permissionCode);

    if (grants.some((grant) => grant.effect === 'deny')) {
      return false;
    }

    return grants.some((grant) => grant.effect === 'allow');
  }
}
