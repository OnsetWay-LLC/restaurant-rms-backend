import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { randomUUID } from 'node:crypto';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { WarehousesService } from '../warehouses/warehouses.service';

import { CreateWarehouseSupplyLinkDto } from './dto/create-warehouse-supply-link.dto';

import {
  WarehouseSupplyLinksRepository,
  WarehouseSupplyLinkScopeRow,
} from './warehouse-supply-links.repository';

import { WarehouseSupplyLink } from './warehouse-supply-links.types';

@Injectable()
export class WarehouseSupplyLinksService {
  constructor(
    private readonly warehousesService: WarehousesService,

    private readonly warehouseSupplyLinksRepository: WarehouseSupplyLinksRepository,
  ) {}

  async createSupplyLink(
    createSupplyLinkDto: CreateWarehouseSupplyLinkDto,
    currentUser: AuthenticatedUserContext,
  ): Promise<WarehouseSupplyLink> {
    /*
     * Warehouse cannot supply itself.
     */
    if (
      createSupplyLinkDto.source_warehouse_id ===
      createSupplyLinkDto.target_warehouse_id
    ) {
      throw new UnprocessableEntityException({
        code: 'WAREHOUSE_SUPPLY_SELF_LINK_NOT_ALLOWED',
        message: 'A warehouse cannot supply itself',
      });
    }

    /*
     * Load both warehouses.
     *
     * Internal lookup deliberately bypasses
     * warehouse endpoint authorization because
     * authorization for this operation is evaluated
     * using both resources together below.
     */
    const sourceWarehouse =
      await this.warehousesService.getWarehouseByIdInternal(
        createSupplyLinkDto.source_warehouse_id,
      );

    const targetWarehouse =
      await this.warehousesService.getWarehouseByIdInternal(
        createSupplyLinkDto.target_warehouse_id,
      );

    /*
     * Resource-based authorization.
     *
     * Parent warehouse has branch_id = null.
     *
     * Parent -> Parent:
     * requires tenant permission.
     *
     * Parent -> Child:
     * requires permission on child branch.
     *
     * Child -> Child:
     * requires permission on every involved branch.
     */
    this.assertSupplyLinkPermission(
      currentUser,
      'inv.warehouse_supply_link.create',
      sourceWarehouse.branch_id,
      targetWarehouse.branch_id,
    );

    /*
     * Current business direction:
     *
     * Parent -> Parent = allowed
     * Parent -> Child  = allowed
     * Child  -> Parent = forbidden
     *
     * Child -> Child remains allowed for now.
     */
    if (
      sourceWarehouse.warehouse_type === 'child' &&
      targetWarehouse.warehouse_type === 'parent'
    ) {
      throw new UnprocessableEntityException({
        code: 'INVALID_WAREHOUSE_SUPPLY_DIRECTION',
        message: 'A child warehouse cannot supply a parent warehouse',
      });
    }

    /*
     * Prevent duplicate source -> target link.
     */
    const existingLink =
      await this.warehouseSupplyLinksRepository.findBySourceAndTarget(
        createSupplyLinkDto.source_warehouse_id,
        createSupplyLinkDto.target_warehouse_id,
      );

    if (existingLink) {
      throw new ConflictException({
        code: 'WAREHOUSE_SUPPLY_LINK_ALREADY_EXISTS',
        message: 'Warehouse supply link already exists',
      });
    }

    return this.warehouseSupplyLinksRepository.create({
      id: randomUUID(),

      source_warehouse_id: createSupplyLinkDto.source_warehouse_id,

      target_warehouse_id: createSupplyLinkDto.target_warehouse_id,

      priority: createSupplyLinkDto.priority ?? 1,

      is_active: true,
    });
  }

  async getAllSupplyLinks(
    currentUser: AuthenticatedUserContext,
  ): Promise<WarehouseSupplyLink[]> {
    const rows =
      await this.warehouseSupplyLinksRepository.findAllWithWarehouseScopes();

    const accessibleLinks: WarehouseSupplyLink[] = [];

    for (const row of rows) {
      const canView = this.canAccessSupplyLink(
        currentUser,
        'inv.warehouse_supply_link.view',
        row.source_branch_id,
        row.target_branch_id,
      );

      if (!canView) {
        continue;
      }

      accessibleLinks.push(this.stripScopeFields(row));
    }

    return accessibleLinks;
  }

  async getSupplyLinkById(
    id: string,
    currentUser: AuthenticatedUserContext,
  ): Promise<WarehouseSupplyLink> {
    const link = await this.warehouseSupplyLinksRepository.findById(id);

    if (!link) {
      throw new NotFoundException({
        code: 'WAREHOUSE_SUPPLY_LINK_NOT_FOUND',
        message: 'Warehouse supply link not found',
      });
    }

    const sourceWarehouse =
      await this.warehousesService.getWarehouseByIdInternal(
        link.source_warehouse_id,
      );

    const targetWarehouse =
      await this.warehousesService.getWarehouseByIdInternal(
        link.target_warehouse_id,
      );

    this.assertSupplyLinkPermission(
      currentUser,
      'inv.warehouse_supply_link.view',
      sourceWarehouse.branch_id,
      targetWarehouse.branch_id,
    );

    return link;
  }

  /*
   * ---------------------------------------------------------
   * Authorization helpers
   * ---------------------------------------------------------
   */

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
      });
    }
  }

  private canAccessSupplyLink(
    currentUser: AuthenticatedUserContext,
    permissionCode: string,
    sourceBranchId: string | null,
    targetBranchId: string | null,
  ): boolean {
    /*
     * Collect only actual branch scopes.
     *
     * Parent warehouse = null branch,
     * so null is intentionally ignored.
     */
    const branchIds = Array.from(
      new Set(
        [sourceBranchId, targetBranchId].filter(
          (branchId): branchId is string => typeof branchId === 'string',
        ),
      ),
    );

    /*
     * Parent -> Parent.
     *
     * No branch exists, therefore this is a
     * restaurant-wide operation.
     */
    if (branchIds.length === 0) {
      return this.hasTenantPermission(currentUser, permissionCode);
    }

    /*
     * User must have authority on every branch
     * participating in the relation.
     */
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
        /*
         * Tenant assignment applies everywhere.
         */
        if (assignment.scope_type === 'tenant') {
          return true;
        }

        /*
         * Branch assignment applies only
         * to its own branch.
         */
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

    /*
     * DENY always wins.
     */
    if (grants.some((grant) => grant.effect === 'deny')) {
      return false;
    }

    /*
     * No ALLOW = default deny.
     */
    return grants.some((grant) => grant.effect === 'allow');
  }

  private stripScopeFields(
    row: WarehouseSupplyLinkScopeRow,
  ): WarehouseSupplyLink {
    const { source_branch_id, target_branch_id, ...link } = row;

    void source_branch_id;
    void target_branch_id;

    return link;
  }
}
