import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { randomUUID } from 'node:crypto';

import { tryHardDelete } from '../../../common/database/hard-delete';
import type { DeleteOutcome } from '../../../common/database/hard-delete';
import { DatabaseService } from '../../../database/database.service';

import { InstanceLimitsRepository } from '../entitlements/instance-limits.repository';

import { RestaurantService } from '../restaurant/restaurant.service';

import { BranchesRepository } from './branches.repository';

import {
  createBranchStore,
  isBranchStoreAuto,
} from '../../inventory/warehouses/branch-store.helper';
import type { CreateBranchDto } from './dto/create-branch.dto';

import type { UpdateBranchDto } from './dto/update-branch.dto';

import type {
  AccessibleBranch,
  Branch,
  UpdateBranchRecord,
} from './branches.types';

@Injectable()
export class BranchesService {
  constructor(
    private readonly databaseService: DatabaseService,

    private readonly restaurantService: RestaurantService,

    private readonly instanceLimitsRepository: InstanceLimitsRepository,

    private readonly branchesRepository: BranchesRepository,
  ) {}

  async createBranch(createBranchDto: CreateBranchDto): Promise<Branch> {
    const restaurant = await this.restaurantService.getProfile();

    /*
     * Normalize user-entered values before:
     *
     * - duplicate checks
     * - persistence
     *
     * This prevents values such as:
     *
     * amman
     * AMMAN
     * Amman
     *
     * from behaving differently where they should
     * represent the same code.
     */
    const code = createBranchDto.code.trim().toUpperCase();

    const name = createBranchDto.name.trim();

    const currencyCode = createBranchDto.currency_code.trim().toUpperCase();

    const countryCode = createBranchDto.country_code.trim().toUpperCase();

    const timezoneCode = createBranchDto.timezone_code.trim();

    const knex = this.databaseService.getConnection();

    return knex.transaction(async (trx) => {
      /*
       * Lock the limits row until the transaction ends.
       *
       * This helps prevent concurrent branch creation
       * requests from both passing the branch-limit check.
       */
      const limits =
        await this.instanceLimitsRepository.findByRestaurantProfileIdForUpdate(
          restaurant.id,
          trx,
        );

      if (!limits) {
        throw new ServiceUnavailableException({
          code: 'INSTANCE_LIMITS_NOT_CONFIGURED',

          message: 'Instance limits are not configured.',
        });
      }

      const currentBranchCount =
        await this.branchesRepository.countByRestaurant(restaurant.id, trx);

      /*
       * Current rule:
       *
       * active + inactive branches are both counted; the head office
       * is free (it is the restaurant itself) and never counted.
       *
       * We keep this behavior until product requirements
       * explicitly define otherwise.
       */
      if (
        createBranchDto.is_head_office !== true &&
        currentBranchCount >= limits.branches_limit
      ) {
        throw new ForbiddenException({
          code: 'ENTITLEMENT_EXCEEDED',

          message: 'Branch limit has been reached.',

          limit: limits.branches_limit,
        });
      }

      const existingBranch = await this.branchesRepository.findByCode(
        restaurant.id,
        code,
        trx,
      );

      if (existingBranch) {
        throw new ConflictException({
          code: 'BRANCH_CODE_ALREADY_EXISTS',

          message: 'Branch code already exists.',
        });
      }

      let parentBranch: Branch | undefined;

      if (createBranchDto.parent_branch_id) {
        parentBranch = await this.branchesRepository.findById(
          createBranchDto.parent_branch_id,
          trx,
        );

        if (!parentBranch) {
          throw new UnprocessableEntityException({
            code: 'INVALID_PARENT_BRANCH',

            message: 'Parent branch does not exist.',
          });
        }

        if (parentBranch.restaurant_profile_id !== restaurant.id) {
          throw new UnprocessableEntityException({
            code: 'INVALID_PARENT_BRANCH',

            message: 'Parent branch does not belong to this restaurant.',
          });
        }

        /* B35: the linking rules also hold for a new child */
        await this.assertLinkAllowed(
          parentBranch.contract_type,
          createBranchDto.contract_type,
        );
      }

      if (
        createBranchDto.is_head_office === true &&
        createBranchDto.parent_branch_id
      ) {
        throw new UnprocessableEntityException({
          code: 'INVALID_HEAD_OFFICE_PARENT',

          message: 'Head office cannot have a parent branch.',
        });
      }

      if (createBranchDto.is_head_office === true) {
        const existingHeadOffice = await this.branchesRepository.findHeadOffice(
          restaurant.id,
          trx,
        );

        if (existingHeadOffice) {
          throw new ConflictException({
            code: 'HEAD_OFFICE_ALREADY_EXISTS',

            message: 'A head office already exists for this restaurant.',
          });
        }
      }

      const taxNumber = createBranchDto.tax_registration_number.trim();

      const commercialNumber =
        createBranchDto.commercial_registration_number.trim();

      if (
        await this.branchesRepository.findRegistrationOwner(
          'tax_registration_number',
          taxNumber,
          trx,
        )
      ) {
        throw new ConflictException({
          code: 'TAX_REGISTRATION_ALREADY_USED',

          message: 'Another branch already uses this tax number.',
        });
      }

      if (
        await this.branchesRepository.findRegistrationOwner(
          'commercial_registration_number',
          commercialNumber,
          trx,
        )
      ) {
        throw new ConflictException({
          code: 'COMMERCIAL_REGISTRATION_ALREADY_USED',

          message: 'Another branch already uses this commercial registration.',
        });
      }

      const branchId = randomUUID();

      const branchPathLabel = `b_${branchId.replace(/-/g, '')}`;

      const levelNo = parentBranch ? parentBranch.level_no + 1 : 0;

      const hierarchyPath = parentBranch
        ? `${parentBranch.hierarchy_path}.${branchPathLabel}`
        : branchPathLabel;

      const created = await this.branchesRepository.create(
        {
          id: branchId,

          restaurant_profile_id: restaurant.id,

          parent_branch_id: createBranchDto.parent_branch_id ?? null,

          hierarchy_path: hierarchyPath,

          level_no: levelNo,

          code,

          name,

          contract_type: createBranchDto.contract_type,

          is_head_office: createBranchDto.is_head_office ?? false,

          currency_code: currencyCode,

          timezone_code: timezoneCode,

          country_code: countryCode,

          ...(createBranchDto.sales_channels
            ? { sales_channels: createBranchDto.sales_channels }
            : {}),

          ...this.coordinates(
            createBranchDto.latitude,
            createBranchDto.longitude,
          ),

          status: 'active',
        },
        trx,
      );

      await this.branchesRepository.insertTaxRegistration(
        created.id,
        taxNumber,
        commercialNumber,
        trx,
      );

      /*
       * Branch store (ستور الفرع) — shelves inside the restaurant.
       */
      if (isBranchStoreAuto()) {
        await createBranchStore(trx, {
          restaurantProfileId: restaurant.id,
          branchId: created.id,
          branchCode: code,
          branchName: name,
        });
      }

      return created;
    });
  }

  async getAllBranches(
    contractType?: string,
    status: string = 'active',
  ): Promise<Branch[]> {
    const restaurant = await this.restaurantService.getProfile();

    if (
      contractType !== undefined &&
      !['company_owned', 'franchise', 'managed_third_party'].includes(
        contractType,
      )
    ) {
      throw new UnprocessableEntityException({
        code: 'INVALID_CONTRACT_TYPE',
        message:
          'contract_type must be company_owned, franchise or managed_third_party.',
      });
    }

    if (!['active', 'archived', 'all'].includes(status)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_STATUS_FILTER',
        message: 'status must be active, archived or all.',
      });
    }

    return this.branchesRepository.findAll(
      restaurant.id,
      contractType,
      status as 'active' | 'archived' | 'all',
    );
  }

  /*
   * POST /organization/branches/:id/restore - undo an archive.
   * The parent (if any) must be active, and the code must still be free.
   */
  async restoreBranch(id: string): Promise<Branch> {
    const branch = await this.getBranchById(id);

    if (!branch.archived_at) {
      throw new ConflictException({
        code: 'BRANCH_NOT_ARCHIVED',
        message: 'This branch is not archived.',
      });
    }

    if (branch.parent_branch_id) {
      const parent = await this.branchesRepository.findById(
        branch.parent_branch_id,
      );

      if (!parent || parent.archived_at) {
        throw new ConflictException({
          code: 'PARENT_BRANCH_ARCHIVED',
          message: 'Restore the parent branch first.',
        });
      }
    }

    const restaurant = await this.restaurantService.getProfile();
    const knex = this.databaseService.getConnection();

    return knex.transaction(async (trx) => {
      const limits =
        await this.instanceLimitsRepository.findByRestaurantProfileIdForUpdate(
          restaurant.id,
          trx,
        );
      const current = await this.branchesRepository.countByRestaurant(
        restaurant.id,
        trx,
      );

      if (
        limits &&
        !branch.is_head_office &&
        current >= limits.branches_limit
      ) {
        throw new UnprocessableEntityException({
          code: 'ENTITLEMENT_EXCEEDED',
          message: 'Branch limit has been reached.',
          limit: limits.branches_limit,
        });
      }

      return this.branchesRepository.restore(trx, id);
    });
  }

  /*
   * Used by the runtime Branch Selector.
   *
   * branchIds MUST come from the authorization context,
   * never from frontend input.
   */
  async getAccessibleBranches(
    branchIds: string[],
  ): Promise<AccessibleBranch[]> {
    return this.branchesRepository.findAccessibleByIds(branchIds);
  }

  async getBranchById(id: string): Promise<Branch> {
    const restaurant = await this.restaurantService.getProfile();

    const branch = await this.branchesRepository.findById(id);

    if (!branch || branch.restaurant_profile_id !== restaurant.id) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',

        message: 'Branch was not found.',
      });
    }

    return branch;
  }

  /*
   * Pending_Changes A — DELETE /organization/branches/:id.
   * Not the head office; nothing may still live in it (sub-branches,
   * warehouses, employees). Never used → deleted; has history → archived
   * (status inactive, hidden from lists and the branch selector).
   */
  async deleteBranch(id: string): Promise<DeleteOutcome> {
    const branch = await this.getBranchById(id);

    if (branch.is_head_office) {
      throw new ConflictException({
        code: 'HEAD_OFFICE_CANNOT_BE_DELETED',
        message: 'The head office branch cannot be deleted.',
      });
    }

    if (branch.archived_at) {
      return { archived: true };
    }

    const dependents = await this.branchesRepository.countDependents(id);

    if (
      dependents.child_branches > 0 ||
      dependents.warehouses > 0 ||
      dependents.active_employees > 0
    ) {
      throw new ConflictException({
        code: 'BRANCH_IN_USE',
        message:
          'Move or delete the sub-branches, warehouses and employees of this branch first.',
        ...dependents,
      });
    }

    const knex = this.databaseService.getConnection();

    return knex.transaction(async (trx) => {
      if (await tryHardDelete(trx, 'branches', id)) {
        return { deleted: true as const };
      }

      await this.branchesRepository.archive(trx, id);

      return { archived: true as const };
    });
  }

  async updateBranch(
    id: string,
    updateBranchDto: UpdateBranchDto,
    actorUserId?: string,
  ): Promise<Branch> {
    const restaurant = await this.restaurantService.getProfile();

    const existingBranch = await this.branchesRepository.findById(id);

    if (
      !existingBranch ||
      existingBranch.restaurant_profile_id !== restaurant.id
    ) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',

        message: 'Branch was not found.',
      });
    }

    /*
     * Normalize only fields actually provided.
     */
    const updateData: Omit<UpdateBranchRecord, 'updated_at'> = {};

    if (updateBranchDto.code !== undefined) {
      updateData.code = updateBranchDto.code.trim().toUpperCase();
    }

    if (updateBranchDto.name !== undefined) {
      updateData.name = updateBranchDto.name.trim();
    }

    let contractChange: { from: string; to: string; reason: string } | null =
      null;

    if (updateBranchDto.contract_type !== undefined) {
      updateData.contract_type = updateBranchDto.contract_type;

      if (updateBranchDto.contract_type !== existingBranch.contract_type) {
        /* O1 (FR-ORG-003 / BR-ORG-02): the linking rules still hold */
        await this.assertContractLinking(
          existingBranch,
          updateBranchDto.contract_type,
        );

        const reason = (
          updateBranchDto.contract_type_change_reason ?? ''
        ).trim();

        if (
          (await this.branchesRepository.hasJournalLines(id)) &&
          (updateBranchDto.confirm_contract_type_change !== true ||
            reason.length === 0)
        ) {
          throw new ConflictException({
            code: 'CONTRACT_TYPE_CHANGE_NEEDS_CONFIRMATION',
            message:
              'This branch has posted journal lines. Send confirm_contract_type_change=true and a contract_type_change_reason to change its contract type.',
            from: existingBranch.contract_type,
            to: updateBranchDto.contract_type,
          });
        }

        contractChange = {
          from: existingBranch.contract_type,
          to: updateBranchDto.contract_type,
          reason,
        };
      }
    }

    if (updateBranchDto.currency_code !== undefined) {
      updateData.currency_code = updateBranchDto.currency_code
        .trim()
        .toUpperCase();

      /*
       * ACC-FX (2026-10-21) — the branch's entries and stock costs are
       * in its currency: it cannot change after the first journal line.
       */
      if (
        updateData.currency_code !==
          existingBranch.currency_code.toUpperCase() &&
        (await this.branchesRepository.hasJournalLines(id))
      ) {
        throw new ConflictException({
          code: 'BRANCH_CURRENCY_LOCKED',
          message:
            'The branch currency cannot change after journal entries were posted for it.',
        });
      }
    }

    if (updateBranchDto.timezone_code !== undefined) {
      updateData.timezone_code = updateBranchDto.timezone_code.trim();
    }

    if (updateBranchDto.country_code !== undefined) {
      updateData.country_code = updateBranchDto.country_code
        .trim()
        .toUpperCase();
    }

    if (updateBranchDto.sales_channels !== undefined) {
      updateData.sales_channels = updateBranchDto.sales_channels;
    }

    if (updateBranchDto.status !== undefined) {
      updateData.status = updateBranchDto.status;
    }

    Object.assign(
      updateData,
      this.coordinates(updateBranchDto.latitude, updateBranchDto.longitude),
    );

    if (Object.keys(updateData).length === 0) {
      throw new BadRequestException({
        code: 'BRANCH_UPDATE_EMPTY',

        message: 'At least one branch field must be provided.',
      });
    }

    /*
     * Duplicate-code validation runs against
     * the normalized value.
     */
    if (updateData.code && updateData.code !== existingBranch.code) {
      const branchWithSameCode = await this.branchesRepository.findByCode(
        restaurant.id,
        updateData.code,
      );

      if (branchWithSameCode) {
        throw new ConflictException({
          code: 'BRANCH_CODE_ALREADY_EXISTS',

          message: 'Branch code already exists.',
        });
      }
    }

    const updatedBranch = await this.branchesRepository.update(id, {
      ...updateData,

      updated_at: new Date(),
    });

    if (!updatedBranch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',

        message: 'Branch was not found.',
      });
    }

    if (contractChange) {
      await this.databaseService
        .getConnection()('org_audit_events')
        .withSchema('app')
        .insert({
          entity: 'branch',
          entity_id: id,
          event_type: 'branch_contract_type_changed',
          branch_id: id,
          before_value: JSON.stringify({ contract_type: contractChange.from }),
          after_value: JSON.stringify({ contract_type: contractChange.to }),
          reason: contractChange.reason || null,
          actor_user_id: actorUserId ?? null,
        });
    }

    return updatedBranch;
  }

  /*
   * O1 - BR-ORG-02 on a contract type change: the new type must be allowed
   * under the parent, and every child type must be allowed under the new
   * type. Same default as the restructure service when no rule row exists.
   */
  private async assertLinkAllowed(
    parentType: string,
    childType: string,
  ): Promise<void> {
    const rule = await this.branchesRepository.findLinkingRule(
      parentType,
      childType,
    );
    const ok =
      rule ??
      !(childType === 'company_owned' && parentType !== 'company_owned');

    if (!ok) {
      throw new ConflictException({
        code: 'CONTRACT_LINKING_RULE_VIOLATED',
        message: `A ${childType} branch may not sit under a ${parentType} branch.`,
        parent_contract_type: parentType,
        child_contract_type: childType,
        data: {
          parent_contract_type: parentType,
          child_contract_type: childType,
        },
      });
    }
  }

  private async assertContractLinking(
    branch: Branch,
    newType: string,
  ): Promise<void> {
    const allowed = async (parent: string, child: string): Promise<boolean> => {
      const rule = await this.branchesRepository.findLinkingRule(parent, child);

      return rule ?? !(child === 'company_owned' && parent !== 'company_owned');
    };

    if (branch.parent_branch_id) {
      const parent = await this.branchesRepository.findById(
        branch.parent_branch_id,
      );

      if (parent && !(await allowed(parent.contract_type, newType))) {
        throw new ConflictException({
          code: 'CONTRACT_LINKING_RULE_VIOLATED',
          message: `A ${newType} branch may not sit under a ${parent.contract_type} branch.`,
          parent_contract_type: parent.contract_type,
          child_contract_type: newType,
        });
      }
    }

    for (const child of await this.branchesRepository.findChildren(branch.id)) {
      if (!(await allowed(newType, child.contract_type))) {
        throw new ConflictException({
          code: 'CONTRACT_LINKING_RULE_VIOLATED',
          message: `A ${child.contract_type} branch may not sit under a ${newType} branch.`,
          parent_contract_type: newType,
          child_contract_type: child.contract_type,
          child_branch_id: child.id,
        });
      }
    }
  }

  /*
   * DLV — the branch location: both coordinates or neither
   * (null + null clears it).
   */
  private coordinates(
    latitude: number | null | undefined,
    longitude: number | null | undefined,
  ): { latitude?: string | null; longitude?: string | null } {
    if (latitude === undefined && longitude === undefined) return {};

    const hasLatitude = latitude !== undefined && latitude !== null;
    const hasLongitude = longitude !== undefined && longitude !== null;

    if (hasLatitude !== hasLongitude) {
      throw new UnprocessableEntityException({
        code: 'BRANCH_COORDINATES_PAIR',
        message: 'Give both latitude and longitude, or neither.',
      });
    }

    return {
      latitude: hasLatitude ? latitude.toFixed(6) : null,
      longitude: hasLongitude ? longitude.toFixed(6) : null,
    };
  }
}
