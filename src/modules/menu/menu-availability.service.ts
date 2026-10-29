import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';

import {
  AvailabilityScheduleDto,
  ListSuspensionsQueryDto,
  SuspendItemDto,
} from './dto/menu-config.dto';

import { NotificationsService } from '../notifications/notifications.service';

import { MenuChangesService } from './menu-changes.service';
import { MenuCombosRepository } from './menu-combos.repository';
import { MenuConfigRepository } from './menu-config.repository';
import type { MenuBranchRow, ScheduleKind } from './menu-config.repository';
import type {
  AvailabilityWindow,
  ItemAvailability,
  Suspension,
  SuspensionView,
} from './menu-config.types';
import { MenuRepository } from './menu.repository';
import type { MenuItem } from './menu.types';

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  );
}

/*
 * True when `time` (HH:MM[:SS]) on `dow` falls in one of the windows
 * (BR-MNU-11: branch local time). A window crossing midnight covers
 * its start day from start_time and the next day until end_time.
 */
export function inSchedule(
  windows: AvailabilityWindow[],
  dow: number,
  time: string,
): boolean {
  if (windows.length === 0) return true;

  const t = time.slice(0, 5);
  const yesterday = (dow + 6) % 7;

  return windows.some((window) => {
    if (!window.crosses_midnight) {
      return (
        window.day_of_week === dow &&
        t >= window.start_time &&
        t < window.end_time
      );
    }

    return (
      (window.day_of_week === dow && t >= window.start_time) ||
      (window.day_of_week === yesterday && t < window.end_time)
    );
  });
}

export interface ScheduleView {
  /* the item, combo or category id */
  item_id: string;
  /*
   * null = the general schedule.
   */
  branch_id: string | null;
  /*
   * What applies: the branch's own windows when it has some, else the
   * general ones; an item / combo without any follows its category
   * (2.7, source "category"). [] = available all the time.
   */
  windows: AvailabilityWindow[];
  source: 'branch' | 'general' | 'category';
  /* 2.7 — the category whose schedule applies (source "category") */
  category_id: string | null;
  general_windows: AvailabilityWindow[];
  branch_windows: AvailabilityWindow[];
}

interface AvailabilityRow {
  id: string;
  status: string;
  branch_id: string | null;
  category_id?: string | null;
}

interface CategoryNode {
  id: string;
  parent_category_id: string | null;
}

/*
 * 2.7 — the windows of the nearest category (itself, then its parents)
 * that has a schedule for this branch or a general one.
 */
function categoryWindows(
  windows: AvailabilityWindow[],
  categories: Map<string, CategoryNode>,
  categoryId: string | null | undefined,
  branchId: string | null,
): { windows: AvailabilityWindow[]; category_id: string | null } {
  let current = categoryId ?? null;
  let guard = 0;

  while (current && guard < 10) {
    const own = branchId
      ? effectiveWindows(windows, current, branchId)
      : windows.filter(
          (window) => window.item_id === current && window.branch_id === null,
        );

    if (own.length > 0) return { windows: own, category_id: current };

    current = categories.get(current)?.parent_category_id ?? null;
    guard += 1;
  }

  return { windows: [], category_id: null };
}

/*
 * The windows that apply in a branch: its own when it has some
 * (frontend issue 2.6), else the general schedule.
 */
function effectiveWindows(
  windows: AvailabilityWindow[],
  id: string,
  branchId: string,
): AvailabilityWindow[] {
  const own = windows.filter((window) => window.item_id === id);
  const branch = own.filter((window) => window.branch_id === branchId);

  return branch.length > 0
    ? branch
    : own.filter((window) => window.branch_id === null);
}

/*
 * FR-MNU-008 / 009 — availability schedule and 86'd per branch.
 * 2.6: a branch can have its own schedule (it replaces the general one
 * there). A 24h day = 00:00 → 00:00 with crosses_midnight.
 */
@Injectable()
export class MenuAvailabilityService {
  constructor(
    private readonly repository: MenuConfigRepository,
    private readonly menuRepository: MenuRepository,
    private readonly combosRepository: MenuCombosRepository,
    private readonly notifications: NotificationsService,
    private readonly changes: MenuChangesService,
  ) {}

  async schedule(
    itemId: string,
    branchId?: string,
    kind: ScheduleKind = 'item',
    scope?: DataScope,
  ): Promise<ScheduleView> {
    const owner = await this.loadOwner(kind, itemId);

    if (branchId) {
      if (scope) assertBranchInScope(scope, branchId);
      await this.loadBranch(branchId);
    }

    const all = await this.repository.listWindows([itemId], kind);
    const general = all.filter((window) => window.branch_id === null);
    const branch = branchId
      ? all.filter((window) => window.branch_id === branchId)
      : [];
    const view: ScheduleView = {
      item_id: itemId,
      branch_id: branchId ?? null,
      windows: branch.length > 0 ? branch : general,
      source: branch.length > 0 ? 'branch' : 'general',
      category_id: null,
      general_windows: general,
      branch_windows: branch,
    };

    if (kind !== 'category' && view.windows.length === 0) {
      const inherited = await this.inherited([owner], branchId ?? null);
      const found = inherited.get(itemId);

      if (found && found.windows.length > 0) {
        view.windows = found.windows;
        view.source = 'category';
        view.category_id = found.category_id;
      }
    }

    return view;
  }

  /*
   * Checklist item #16 — ids of the combos that have a required slot
   * (min_select >= 1) with no available item in this branch.
   */
  private async comboComponentBlock(
    comboIds: string[],
    branchId: string,
  ): Promise<Set<string>> {
    const slotItems = await this.combosRepository.listSlotItemsForCombos(
      this.combosRepository.knex,
      comboIds,
    );

    if (slotItems.length === 0) return new Set<string>();

    const componentItems = await this.combosRepository.findItems(
      this.combosRepository.knex,
      [...new Set(slotItems.map((row) => row.item_id))],
    );
    const availability = await this.resolve(componentItems, branchId, 'item');
    const availableIds = new Set(
      availability.filter((row) => row.available).map((row) => row.item_id),
    );
    const slots = new Map<
      string,
      { comboId: string; required: boolean; hasAvailable: boolean }
    >();

    for (const row of slotItems) {
      const slot = slots.get(row.slot_id) ?? {
        comboId: row.combo_id,
        required: row.required,
        hasAvailable: false,
      };

      if (availableIds.has(row.item_id)) slot.hasAvailable = true;
      slots.set(row.slot_id, slot);
    }

    const blocked = new Set<string>();

    for (const slot of slots.values()) {
      if (slot.required && !slot.hasAvailable) blocked.add(slot.comboId);
    }

    return blocked;
  }

  /*
   * 2.7 — category windows for rows without a schedule of their own.
   */
  private async inherited(
    rows: AvailabilityRow[],
    branchId: string | null,
  ): Promise<
    Map<string, { windows: AvailabilityWindow[]; category_id: string | null }>
  > {
    const result = new Map<
      string,
      { windows: AvailabilityWindow[]; category_id: string | null }
    >();
    const withCategory = rows.filter((row) => row.category_id);

    if (withCategory.length === 0) return result;

    const categories = new Map<string, CategoryNode>(
      (await this.menuRepository.listCategories(true)).map((row) => [
        row.id,
        { id: row.id, parent_category_id: row.parent_category_id },
      ]),
    );
    const windows = await this.repository.listWindows(
      [...categories.keys()],
      'category',
    );

    for (const row of withCategory) {
      result.set(
        row.id,
        categoryWindows(windows, categories, row.category_id, branchId),
      );
    }

    return result;
  }

  /*
   * PUT replaces the whole schedule. General: [] = available all the
   * time. Branch (?branch_id=): [] = remove the branch schedule (back to
   * the general one). The general schedule needs restaurant-wide scope.
   */
  async setSchedule(
    itemId: string,
    dto: AvailabilityScheduleDto,
    branchId?: string,
    kind: ScheduleKind = 'item',
    scope?: DataScope,
  ): Promise<ScheduleView> {
    const owner = await this.loadOwner(kind, itemId);

    if (scope) assertBranchInScope(scope, branchId ?? null);

    if (branchId) {
      await this.loadBranch(branchId);

      if (owner.branch_id && owner.branch_id !== branchId) {
        throw new UnprocessableEntityException({
          code: 'ITEM_NOT_IN_BRANCH',
          message: 'The item belongs to another branch.',
        });
      }
    }

    for (const [index, window] of dto.windows.entries()) {
      if (!window.crosses_midnight && window.end_time <= window.start_time) {
        throw new UnprocessableEntityException({
          code: 'INVALID_TIME_WINDOW',
          message:
            'end_time must be after start_time (or set crosses_midnight).',
          index,
        });
      }

      if (
        window.crosses_midnight &&
        window.end_time > window.start_time &&
        window.end_time !== '00:00'
      ) {
        throw new UnprocessableEntityException({
          code: 'INVALID_TIME_WINDOW',
          message:
            'A window crossing midnight ends before it starts (e.g. 22:00 → 02:00).',
          index,
        });
      }
    }

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.replaceWindows(
        trx,
        itemId,
        dto.windows.map((window) => ({
          day_of_week: window.day_of_week,
          start_time: window.start_time,
          end_time: window.end_time,
          crosses_midnight: window.crosses_midnight ?? false,
        })),
        kind,
        branchId ?? null,
      );
    });

    return this.schedule(itemId, branchId, kind);
  }

  async availability(
    itemId: string,
    branchId: string,
    scope: DataScope,
  ): Promise<ItemAvailability> {
    const item = await this.loadItem(itemId);

    assertBranchInScope(scope, branchId);

    const [result] = await this.resolve([item], branchId);

    return result;
  }

  /*
   * Batch availability (also used by the branch menu). A combo has no
   * 86 of its own — it follows its slot items (checklist item #16).
   */
  async resolve(
    items: AvailabilityRow[],
    branchId: string,
    kind: 'item' | 'combo' = 'item',
  ): Promise<ItemAvailability[]> {
    const branch = await this.loadBranch(branchId);

    await this.repository.endExpired();

    const ids = items.map((item) => item.id);
    const now = await this.repository.localNow(branch.timezone_code ?? 'UTC');
    const windows = await this.repository.listWindows(ids, kind);
    const suspensions =
      kind === 'item'
        ? await this.repository.findOpenSuspensions(ids, branchId)
        : [];
    const inherited = await this.inherited(items, branchId);

    /*
     * Checklist item #16 — a combo is unavailable once a required
     * slot (min_select >= 1) has no available item left to fill it.
     */
    const blockedCombos =
      kind === 'combo' && ids.length > 0
        ? await this.comboComponentBlock(ids, branchId)
        : new Set<string>();

    return items.map((item) => {
      let own = effectiveWindows(windows, item.id, branchId);

      if (own.length === 0) own = inherited.get(item.id)?.windows ?? [];
      const suspension =
        suspensions.find((row) => row.item_id === item.id) ?? null;
      let reason: ItemAvailability['reason'] = null;

      if (item.status !== 'active') reason = 'item_not_active';
      else if (item.branch_id && item.branch_id !== branchId)
        reason = 'other_branch';
      else if (blockedCombos.has(item.id)) reason = 'component_unavailable';
      else if (suspension) reason = 'suspended';
      else if (!inSchedule(own, now.dow, now.time)) reason = 'outside_schedule';

      return {
        item_id: item.id,
        branch_id: branchId,
        available: reason === null,
        reason,
        local_time: now.time.slice(0, 5),
        local_day_of_week: now.dow,
        suspension,
        today_windows: own
          .filter((window) => window.day_of_week === now.dow)
          .map((window) => ({
            start_time: window.start_time,
            end_time: window.end_time,
            crosses_midnight: window.crosses_midnight,
          })),
      };
    });
  }

  /* ------------------------------ 86'd ---------------------------- */

  async suspend(
    itemId: string,
    dto: SuspendItemDto,
    actorUserId: string,
    scope: DataScope,
    auto?: { inventory_item_id: string; item_name: string }[],
  ): Promise<Suspension> {
    const item = await this.loadItem(itemId);

    assertBranchInScope(scope, dto.branch_id);

    const branch = await this.loadBranch(dto.branch_id);

    if (item.branch_id && item.branch_id !== dto.branch_id) {
      throw new UnprocessableEntityException({
        code: 'ITEM_NOT_IN_BRANCH',
        message: 'The item belongs to another branch.',
      });
    }

    if (
      dto.auto_reset_at &&
      new Date(dto.auto_reset_at).getTime() <= Date.now()
    ) {
      throw new UnprocessableEntityException({
        code: 'INVALID_AUTO_RESET',
        message: 'auto_reset_at must be in the future.',
      });
    }

    await this.repository.endExpired();

    try {
      const id = await this.repository.insertSuspension({
        item_id: itemId,
        branch_id: dto.branch_id,
        reason: dto.reason?.trim() || null,
        started_by: actorUserId,
        auto_reset_at: dto.auto_reset_at ?? null,
        source: auto ? 'auto' : 'manual',
        auto_missing: auto ? JSON.stringify(auto) : null,
      });
      const suspension = (await this.repository.findSuspension(
        id,
      )) as Suspension;

      await this.changes.touch(dto.branch_id);
      await this.notifications.notifySafe({
        type: 'menu.item_suspended',
        params: {
          item_name: item.name,
          item_names: item.names,
          branch_name: branch.name,
          reason: suspension.reason,
          source: suspension.source,
          missing: auto ?? [],
          auto_reset_at: suspension.auto_reset_at,
        },
        entity: { kind: 'menu_suspension', id, label: item.name },
        branchId: dto.branch_id,
        actorUserId: auto ? null : actorUserId,
        recipients: {
          permissions: [{ code: 'mnu.item.suspend', branchId: dto.branch_id }],
        },
        excludeUserIds: auto ? [] : [actorUserId],
        dedupeKey: `menu.item_suspended:${id}`,
      });

      return suspension;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'ITEM_ALREADY_86D',
          message: "The item is already 86'd in this branch.",
        });
      }
      throw error;
    }
  }

  async reset(
    itemId: string,
    recordId: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<Suspension> {
    await this.repository.endExpired();

    const record = await this.repository.findSuspension(recordId);

    if (!record || record.item_id !== itemId) {
      throw new NotFoundException({
        code: 'RECORD_NOT_FOUND',
        message: '86 record was not found.',
      });
    }

    assertBranchInScope(scope, record.branch_id);

    if ((await this.repository.endSuspension(recordId, actorUserId)) === 0) {
      throw new ConflictException({
        code: 'ALREADY_ENDED',
        message: 'The item is already back on sale.',
      });
    }

    const item = await this.loadItem(itemId);
    const branch = await this.repository.findBranch(record.branch_id);
    const auto = record.source === 'auto';

    await this.changes.touch(record.branch_id);

    try {
      await this.notifications.resolve(
        this.repository.knex,
        { kind: 'menu_suspension', id: recordId },
        ['menu.item_suspended'],
      );
    } catch {
      /* a notification problem never breaks the action */
    }

    await this.notifications.notifySafe({
      type: 'menu.item_resumed',
      params: {
        item_name: item.name,
        item_names: item.names,
        branch_name: branch?.name ?? null,
        source: auto ? 'auto' : 'manual',
      },
      entity: { kind: 'menu_suspension', id: recordId, label: item.name },
      branchId: record.branch_id,
      actorUserId: auto ? null : actorUserId,
      recipients: {
        permissions: [{ code: 'mnu.item.suspend', branchId: record.branch_id }],
      },
      excludeUserIds: auto ? [] : [actorUserId],
      dedupeKey: `menu.item_resumed:${recordId}`,
    });

    return (await this.repository.findSuspension(recordId)) as Suspension;
  }

  async list(
    query: ListSuspensionsQueryDto,
    scope: DataScope,
  ): Promise<SuspensionView[]> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    await this.repository.endExpired();

    return this.repository.listSuspensions(
      {
        branch_id: query.branch_id,
        item_id: query.item_id,
        include_ended: query.include_ended === 'true',
      },
      scope,
    );
  }

  private async loadBranch(id: string): Promise<MenuBranchRow> {
    const branch = await this.repository.findBranch(id);

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    return branch;
  }

  private async loadOwner(
    kind: ScheduleKind,
    id: string,
  ): Promise<AvailabilityRow> {
    if (kind === 'item') return this.loadItem(id);

    if (kind === 'category') {
      const category = await this.menuRepository.findCategory(
        this.menuRepository.knex,
        id,
      );

      if (!category) {
        throw new NotFoundException({
          code: 'CATEGORY_NOT_FOUND',
          message: 'Menu category was not found.',
        });
      }

      return category;
    }

    const combo = await this.combosRepository.findCombo(
      this.combosRepository.knex,
      id,
    );

    if (!combo) {
      throw new NotFoundException({
        code: 'COMBO_NOT_FOUND',
        message: 'Combo was not found.',
      });
    }

    return combo;
  }

  private async loadItem(id: string): Promise<MenuItem> {
    const item = await this.menuRepository.findItem(
      this.menuRepository.knex,
      id,
    );

    if (!item) {
      throw new NotFoundException({
        code: 'ITEM_NOT_FOUND',
        message: 'Menu item was not found.',
      });
    }

    return item;
  }
}
