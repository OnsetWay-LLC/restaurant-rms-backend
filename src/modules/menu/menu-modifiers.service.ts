import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';

import {
  BranchOverrideDto,
  CreateModifierGroupDto,
  LinkModifierGroupDto,
  ModifierOptionDto,
  UpdateModifierGroupDto,
  UpdateModifierOptionDto,
} from './dto/modifier.dto';

import { MenuLocaleService } from './menu-locale.service';
import type { MenuSettings } from './menu-locale.service';
import { MenuRepository } from './menu.repository';
import type {
  ModifierGroup,
  ModifierGroupView,
  ModifierOption,
} from './menu.types';

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  );
}

/*
 * FR-MNU-003 / 004 — modifier groups, options, item links and branch
 * overrides (BR-MNU-04 / 06).
 */
@Injectable()
export class MenuModifiersService {
  constructor(
    private readonly repository: MenuRepository,
    private readonly locale: MenuLocaleService,
  ) {}

  /*
   * 2.12 — the items a group is linked to (before changing it).
   */
  async groupItems(id: string): Promise<{
    group_id: string;
    items: {
      item_id: string;
      item_name: string;
      names: object;
      status: string;
    }[];
  }> {
    await this.loadGroup(id);

    return {
      group_id: id,
      items: await this.repository.listGroupItems(id),
    };
  }

  /*
   * 2.10 — every option switched off per branch, in one list.
   */
  listOverrides(
    branchId: string | undefined,
    includeExpired: boolean,
    scope: DataScope,
  ): Promise<unknown[]> {
    if (branchId) assertBranchInScope(scope, branchId);

    return this.repository.listAllOverrides({
      branch_id: branchId,
      include_expired: includeExpired,
      scope,
    });
  }

  async list(
    includeInactive: boolean,
    ids?: string[],
  ): Promise<ModifierGroupView[]> {
    const groups = await this.repository.listGroups(includeInactive, ids);
    const options = await this.repository.listOptions(
      groups.map((group) => group.id),
      includeInactive,
    );
    const overrides = await this.repository.listOverrides(
      options.map((option) => option.id),
    );

    return groups.map((group) => ({
      ...group,
      options: options
        .filter((option) => option.modifier_group_id === group.id)
        .map((option) => ({
          ...option,
          branch_overrides: overrides.filter(
            (override) => override.modifier_option_id === option.id,
          ),
        })),
    }));
  }

  async get(id: string): Promise<ModifierGroupView> {
    const [group] = await this.list(true, [id]);

    if (!group) {
      throw new NotFoundException({
        code: 'MODIFIER_GROUP_NOT_FOUND',
        message: 'Modifier group was not found.',
      });
    }

    return group;
  }

  async create(
    dto: CreateModifierGroupDto,
    actorUserId: string,
  ): Promise<ModifierGroupView> {
    const isRequired = dto.is_required ?? false;

    this.assertRange(dto.min_select, dto.max_select, isRequired);

    const settings = await this.locale.settings();
    const names = this.requiredNames(settings, {}, dto.name, dto.names);
    const optionRows = (dto.options ?? []).map((option, index) =>
      this.optionRow('', option, index, settings),
    );

    this.assertDefaults(
      optionRows.filter((row) => row.is_default === true).length,
      dto.max_select,
    );

    const id = await this.repository.knex.transaction(async (trx) => {
      const groupId = await this.repository.insertGroup(trx, {
        name: names.primary,
        names: names.map,
        min_select: dto.min_select,
        max_select: dto.max_select,
        is_required: isRequired,
        created_by: actorUserId,
      });

      await this.repository.insertOptions(
        trx,
        optionRows.map((row) => ({ ...row, modifier_group_id: groupId })),
      );

      return groupId;
    });

    return this.get(id);
  }

  async update(
    id: string,
    dto: UpdateModifierGroupDto,
    actorUserId: string,
  ): Promise<ModifierGroupView> {
    const group = await this.loadGroup(id);
    const min = dto.min_select ?? group.min_select;
    const max = dto.max_select ?? group.max_select;
    const isRequired = dto.is_required ?? group.is_required;

    this.assertRange(min, max, isRequired);

    const data: Record<string, unknown> = {};
    const names = this.locale.mergeTranslations(
      await this.locale.settings(),
      group.names,
      dto.name,
      dto.names,
      { field: 'names', required: true, maxLength: 120 },
    );

    if (names) {
      data.name = names.primary;
      data.names = names.map;
    }

    if (dto.max_select !== undefined) {
      this.assertDefaults(
        await this.repository.countDefaultOptions(this.repository.knex, id),
        max,
      );
    }

    if (dto.min_select !== undefined) data.min_select = dto.min_select;
    if (dto.max_select !== undefined) data.max_select = dto.max_select;
    if (dto.is_required !== undefined) data.is_required = dto.is_required;
    if (dto.status !== undefined) data.status = dto.status;

    if (Object.keys(data).length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    await this.repository.updateGroup(this.repository.knex, id, {
      ...data,
      updated_by: actorUserId,
    });

    return this.get(id);
  }

  async addOption(
    groupId: string,
    dto: ModifierOptionDto,
  ): Promise<ModifierGroupView> {
    const group = await this.loadGroup(groupId);
    const row = this.optionRow(
      groupId,
      dto,
      dto.sort_order ?? 0,
      await this.locale.settings(),
    );

    if (row.is_default === true) {
      this.assertDefaults(
        (await this.repository.countDefaultOptions(
          this.repository.knex,
          groupId,
        )) + 1,
        group.max_select,
      );
    }

    await this.repository.insertOptions(this.repository.knex, [row]);

    return this.get(groupId);
  }

  /*
   * BR-MNU-05 — options are deactivated, never deleted.
   */
  async updateOption(
    optionId: string,
    dto: UpdateModifierOptionDto,
  ): Promise<ModifierGroupView> {
    const option = await this.loadOption(optionId);
    const data: Record<string, unknown> = {};
    const names = this.locale.mergeTranslations(
      await this.locale.settings(),
      option.names,
      dto.name,
      dto.names,
      { field: 'names', required: true, maxLength: 120 },
    );

    if (names) {
      data.name = names.primary;
      data.names = names.map;
    }

    if (dto.is_default !== undefined) {
      data.is_default = dto.is_default;

      if (dto.is_default) {
        const group = await this.loadGroup(option.modifier_group_id);

        this.assertDefaults(
          (await this.repository.countDefaultOptions(
            this.repository.knex,
            group.id,
            optionId,
          )) + 1,
          group.max_select,
        );
      }
    }

    if (dto.price_delta !== undefined)
      data.price_delta = new Decimal(dto.price_delta).toFixed(4);
    if (dto.sort_order !== undefined) data.sort_order = dto.sort_order;
    if (dto.status !== undefined) data.status = dto.status;
    if (dto.layer_art !== undefined)
      data.layer_art = dto.layer_art?.trim() || null;
    if (dto.layer_count !== undefined) data.layer_count = dto.layer_count;

    if (Object.keys(data).length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    await this.repository.updateOption(optionId, data);

    return this.get(option.modifier_group_id);
  }

  /*
   * FR-MNU-004 — switch an option off in one branch (optionally until
   * expires_at; an expired override is ignored).
   */
  async disableInBranch(
    optionId: string,
    dto: BranchOverrideDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<ModifierGroupView> {
    const option = await this.loadOption(optionId);

    assertBranchInScope(scope, dto.branch_id);

    if (!(await this.repository.branchExists(dto.branch_id))) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    if (dto.expires_at && new Date(dto.expires_at).getTime() <= Date.now()) {
      throw new UnprocessableEntityException({
        code: 'INVALID_EXPIRY',
        message: 'expires_at must be in the future.',
      });
    }

    await this.repository.upsertOverride({
      modifier_option_id: optionId,
      branch_id: dto.branch_id,
      reason: dto.reason?.trim() || null,
      expires_at: dto.expires_at ?? null,
      created_by: actorUserId,
      created_at: new Date(),
    });

    return this.get(option.modifier_group_id);
  }

  async enableInBranch(
    optionId: string,
    branchId: string,
    scope: DataScope,
  ): Promise<ModifierGroupView> {
    const option = await this.loadOption(optionId);

    assertBranchInScope(scope, branchId);

    if ((await this.repository.deleteOverride(optionId, branchId)) === 0) {
      throw new NotFoundException({
        code: 'OVERRIDE_NOT_FOUND',
        message: 'The option is not switched off in this branch.',
      });
    }

    return this.get(option.modifier_group_id);
  }

  /* ------------------------------ item links ---------------------- */

  async groupsOfItem(
    itemId: string,
  ): Promise<
    (ModifierGroupView & { link_id: string; display_order: number })[]
  > {
    const links = await this.repository.listItemLinks(itemId);

    if (links.length === 0) return [];

    const groups = new Map(
      (
        await this.list(
          true,
          links.map((link) => link.modifier_group_id),
        )
      ).map((group) => [group.id, group]),
    );

    return links.flatMap((link) => {
      const group = groups.get(link.modifier_group_id);

      return group
        ? [{ ...group, link_id: link.id, display_order: link.display_order }]
        : [];
    });
  }

  async link(itemId: string, dto: LinkModifierGroupDto): Promise<void> {
    if (!(await this.repository.findItem(this.repository.knex, itemId))) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Menu item was not found.',
      });
    }

    const group = await this.loadGroup(dto.modifier_group_id);

    if (group.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'MODIFIER_GROUP_INACTIVE',
        message: 'The modifier group is inactive.',
      });
    }

    if (
      (await this.repository.countActiveOptions(
        this.repository.knex,
        group.id,
      )) === 0
    ) {
      throw new UnprocessableEntityException({
        code: 'MODIFIER_GROUP_EMPTY',
        message: 'Add options to the modifier group first.',
      });
    }

    try {
      await this.repository.insertLink({
        item_id: itemId,
        modifier_group_id: group.id,
        display_order: dto.display_order ?? 0,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'DUPLICATE_LINK',
          message: 'The group is already linked to this item.',
        });
      }
      throw error;
    }
  }

  async relink(
    itemId: string,
    groupId: string,
    displayOrder: number,
  ): Promise<void> {
    if (
      (await this.repository.updateLink(itemId, groupId, displayOrder)) === 0
    ) {
      throw new NotFoundException({
        code: 'LINK_NOT_FOUND',
        message: 'The group is not linked to this item.',
      });
    }
  }

  async unlink(itemId: string, groupId: string): Promise<void> {
    if ((await this.repository.deleteLink(itemId, groupId)) === 0) {
      throw new NotFoundException({
        code: 'LINK_NOT_FOUND',
        message: 'The group is not linked to this item.',
      });
    }
  }

  /* ------------------------------ helpers ------------------------- */

  /*
   * BR-MNU-04: 0 ≤ min ≤ max; a required group needs min ≥ 1.
   */
  private assertRange(min: number, max: number, isRequired: boolean): void {
    if (min > max) {
      throw new UnprocessableEntityException({
        code: 'INVALID_SELECTION_RANGE',
        message: 'min_select must not be more than max_select.',
      });
    }

    if (isRequired && min < 1) {
      throw new UnprocessableEntityException({
        code: 'INVALID_SELECTION_RANGE',
        message: 'A required group needs min_select of at least 1.',
      });
    }
  }

  private optionRow(
    groupId: string,
    option: ModifierOptionDto,
    index: number,
    settings: MenuSettings,
  ): Record<string, unknown> {
    const names = this.requiredNames(settings, {}, option.name, option.names);

    return {
      modifier_group_id: groupId,
      name: names.primary,
      names: names.map,
      price_delta: new Decimal(option.price_delta ?? 0).toFixed(4),
      is_default: option.is_default ?? false,
      sort_order: option.sort_order ?? index,
      layer_art: option.layer_art?.trim() || null,
      layer_count: option.layer_count ?? null,
    };
  }

  private requiredNames(
    settings: MenuSettings,
    current: Record<string, string>,
    name: string | undefined,
    names: Record<string, string | null> | undefined,
  ): { map: Record<string, string>; primary: string } {
    const merged = this.locale.mergeTranslations(
      settings,
      current,
      name,
      names,
      { field: 'names', required: true, maxLength: 120 },
    );

    if (!merged?.primary) {
      throw new UnprocessableEntityException({
        code: 'PRIMARY_NAME_REQUIRED',
        message: `names is required in the first menu language (${settings.primary_language}).`,
        field: 'names',
        language: settings.primary_language,
      });
    }

    return { map: merged.map, primary: merged.primary };
  }

  /*
   * 2.11 — no more defaults than the group lets the customer pick.
   */
  private assertDefaults(count: number, maxSelect: number): void {
    if (count > maxSelect) {
      throw new UnprocessableEntityException({
        code: 'TOO_MANY_DEFAULTS',
        message: 'More default options than max_select.',
        max_select: maxSelect,
      });
    }
  }

  private async loadGroup(id: string): Promise<ModifierGroup> {
    const group = await this.repository.findGroup(this.repository.knex, id);

    if (!group) {
      throw new NotFoundException({
        code: 'MODIFIER_GROUP_NOT_FOUND',
        message: 'Modifier group was not found.',
      });
    }

    return group;
  }

  private async loadOption(id: string): Promise<ModifierOption> {
    const option = await this.repository.findOption(id);

    if (!option) {
      throw new NotFoundException({
        code: 'MODIFIER_OPTION_NOT_FOUND',
        message: 'Modifier option was not found.',
      });
    }

    return option;
  }
}
