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

import { MenuConfigRepository } from './menu-config.repository';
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

/*
 * FR-MNU-008 / 009 — availability schedule and 86'd per branch.
 */
@Injectable()
export class MenuAvailabilityService {
  constructor(
    private readonly repository: MenuConfigRepository,
    private readonly menuRepository: MenuRepository,
  ) {}

  async schedule(
    itemId: string,
  ): Promise<{ item_id: string; windows: AvailabilityWindow[] }> {
    await this.loadItem(itemId);

    return {
      item_id: itemId,
      windows: await this.repository.listWindows([itemId]),
    };
  }

  /*
   * PUT replaces the whole schedule; [] = available all the time.
   */
  async setSchedule(
    itemId: string,
    dto: AvailabilityScheduleDto,
  ): Promise<{ item_id: string; windows: AvailabilityWindow[] }> {
    await this.loadItem(itemId);

    for (const [index, window] of dto.windows.entries()) {
      if (!window.crosses_midnight && window.end_time <= window.start_time) {
        throw new UnprocessableEntityException({
          code: 'INVALID_TIME_WINDOW',
          message:
            'end_time must be after start_time (or set crosses_midnight).',
          index,
        });
      }

      if (window.crosses_midnight && window.end_time > window.start_time) {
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
          item_id: itemId,
          day_of_week: window.day_of_week,
          start_time: window.start_time,
          end_time: window.end_time,
          crosses_midnight: window.crosses_midnight ?? false,
        })),
      );
    });

    return this.schedule(itemId);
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
   * Batch availability (also used by the branch menu).
   */
  async resolve(
    items: MenuItem[],
    branchId: string,
  ): Promise<ItemAvailability[]> {
    const branch = await this.repository.findBranch(branchId);

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    await this.repository.endExpired();

    const ids = items.map((item) => item.id);
    const now = await this.repository.localNow(branch.timezone_code ?? 'UTC');
    const windows = await this.repository.listWindows(ids);
    const suspensions = await this.repository.findOpenSuspensions(
      ids,
      branchId,
    );

    return items.map((item) => {
      const own = windows.filter((window) => window.item_id === item.id);
      const suspension =
        suspensions.find((row) => row.item_id === item.id) ?? null;
      let reason: ItemAvailability['reason'] = null;

      if (item.status !== 'active') reason = 'item_not_active';
      else if (item.branch_id && item.branch_id !== branchId)
        reason = 'other_branch';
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
  ): Promise<Suspension> {
    const item = await this.loadItem(itemId);

    assertBranchInScope(scope, dto.branch_id);

    if (!(await this.repository.findBranch(dto.branch_id))) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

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
      });

      return (await this.repository.findSuspension(id)) as Suspension;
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
