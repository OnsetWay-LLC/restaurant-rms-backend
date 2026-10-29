import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';
import Decimal from 'decimal.js';

import type {
  CreateBranchRateDto,
  CreateTaxGroupDto,
  CreateTaxRateDto,
  ListOverridesQueryDto,
  ListTaxRatesQueryDto,
  UpdateTaxGroupDto,
} from './dto/tax.dto';
import { TaxRepository } from './tax.repository';
import type {
  BranchRate,
  BranchRow,
  EffectiveGroupRate,
  OverrideView,
  TaxGroup,
  TaxRate,
} from './tax.types';

type LivePeriod = {
  id: string;
  effective_from: string;
  effective_to: string | null;
};

function dayBefore(date: string): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - 1);

  return value.toISOString().slice(0, 10);
}

function groupNotFound(): NotFoundException {
  return new NotFoundException({
    code: 'TAX_GROUP_NOT_FOUND',
    message: 'Tax group was not found.',
  });
}

/*
 * TAX T-1 — tax groups, head office rates per country and branch rate
 * overrides (FR-TAX-001 / 009, decisions 2026-10-13).
 */
@Injectable()
export class TaxRatesService {
  constructor(private readonly repository: TaxRepository) {}

  /* ------------------------------ groups -------------------------- */

  listGroups(includeInactive: boolean): Promise<TaxGroup[]> {
    return this.repository.listGroups(includeInactive);
  }

  async getGroup(id: string): Promise<
    TaxGroup & {
      usage: { menu_items: number; channels: number };
      rates: TaxRate[];
    }
  > {
    const group = await this.repository.findGroup(id);

    if (!group) throw groupNotFound();

    return {
      ...group,
      usage: await this.repository.groupUsage(group.code, group.id),
      rates: await this.repository.listRates({ tax_group_id: id }),
    };
  }

  async createGroup(dto: CreateTaxGroupDto, actor: string): Promise<TaxGroup> {
    const id = await this.repository.knex.transaction(async (trx) => {
      const exists = await this.repository.findGroupByCode(dto.code, trx);

      if (exists) {
        throw new ConflictException({
          code: 'TAX_GROUP_CODE_EXISTS',
          message: `Tax group code ${dto.code} already exists.`,
        });
      }

      const data = {
        code: dto.code,
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        tax_treatment: dto.tax_treatment,
        created_by: actor,
      };
      const newId = await this.repository.insertGroup(trx, data);

      await this.repository.audit(trx, {
        entity: 'tax_group',
        entity_id: newId,
        action: 'create',
        new_values: data,
        changed_by: actor,
      });

      return newId;
    });

    return (await this.repository.findGroup(id)) as TaxGroup;
  }

  async updateGroup(
    id: string,
    dto: UpdateTaxGroupDto,
    actor: string,
  ): Promise<TaxGroup & { usage: { menu_items: number; channels: number } }> {
    await this.repository.knex.transaction(async (trx) => {
      const group = await this.repository.lockGroup(trx, id);

      if (!group) throw groupNotFound();

      const data: Record<string, unknown> = {};
      const oldValues: Record<string, unknown> = {};

      if (dto.name !== undefined && dto.name.trim() !== group.name) {
        data.name = dto.name.trim();
        oldValues.name = group.name;
      }

      if (dto.description !== undefined) {
        const value = dto.description?.trim() || null;

        if (value !== group.description) {
          data.description = value;
          oldValues.description = group.description;
        }
      }

      if (dto.is_active !== undefined && dto.is_active !== group.is_active) {
        data.is_active = dto.is_active;
        oldValues.is_active = group.is_active;
      }

      if (Object.keys(data).length === 0) return;

      await this.repository.updateGroup(trx, id, {
        ...data,
        updated_by: actor,
        updated_at: new Date(),
      });
      await this.repository.audit(trx, {
        entity: 'tax_group',
        entity_id: id,
        action: data.is_active === false ? 'deactivate' : 'update',
        old_values: oldValues,
        new_values: data,
        changed_by: actor,
      });
    });

    const group = (await this.repository.findGroup(id)) as TaxGroup;

    return {
      ...group,
      usage: await this.repository.groupUsage(group.code, group.id),
    };
  }

  /* ------------------------------ head office rates --------------- */

  listRates(query: ListTaxRatesQueryDto): Promise<TaxRate[]> {
    return this.repository.listRates(query);
  }

  async createRate(dto: CreateTaxRateDto, actor: string): Promise<TaxRate> {
    const headOffice = await this.requireHeadOffice();

    const id = await this.repository.knex.transaction(async (trx) => {
      const group = await this.lockStandardGroup(trx, dto.tax_group_id);
      const today = await this.repository.todayIn(
        headOffice.timezone_code,
        trx,
      );

      this.assertNotPast(dto.effective_from, today);

      const live = await this.repository.liveRates(
        trx,
        group.id,
        dto.country_code,
      );
      const open = this.assertNoOverlap(live, dto.effective_from);

      if (open) {
        await this.repository.updateRate(trx, open.id, {
          effective_to: dayBefore(dto.effective_from),
        });
      }

      const data = {
        tax_group_id: group.id,
        country_code: dto.country_code,
        rate_value: new Decimal(dto.rate_value).toFixed(4),
        effective_from: dto.effective_from,
        created_by: actor,
      };
      const newId = await this.repository.insertRate(trx, data);

      await this.repository.audit(trx, {
        entity: 'tax_rate',
        entity_id: newId,
        action: 'create',
        old_values: open ? { closed_rate_id: open.id } : undefined,
        new_values: { ...data, tax_group_code: group.code },
        changed_by: actor,
      });

      return newId;
    });

    return (await this.repository.findRate(id)) as TaxRate;
  }

  /*
   * Only a rate that is not in effect yet (entered by mistake). The
   * previous rate is opened again.
   */
  async cancelRate(id: string, actor: string): Promise<TaxRate> {
    const headOffice = await this.requireHeadOffice();
    const rate = await this.repository.findRate(id);

    if (!rate) {
      throw new NotFoundException({
        code: 'TAX_RATE_NOT_FOUND',
        message: 'Tax rate was not found.',
      });
    }

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.lockGroup(trx, rate.tax_group_id);

      const current = (await this.repository.findRate(id, trx)) as TaxRate;
      const today = await this.repository.todayIn(
        headOffice.timezone_code,
        trx,
      );

      if (current.cancelled_at) {
        throw new ConflictException({
          code: 'TAX_RATE_ALREADY_CANCELLED',
          message: 'The rate is already cancelled.',
        });
      }

      if (current.effective_from <= today) {
        throw new ConflictException({
          code: 'TAX_RATE_ALREADY_EFFECTIVE',
          message:
            'A rate in effect cannot be cancelled; add a new rate with a later date instead.',
        });
      }

      await this.repository.updateRate(trx, id, {
        cancelled_by: actor,
        cancelled_at: new Date(),
      });

      const previous = await this.reopenPrevious(
        await this.repository.liveRates(
          trx,
          current.tax_group_id,
          current.country_code,
        ),
        current,
        (prevId, effectiveTo) =>
          this.repository.updateRate(trx, prevId, {
            effective_to: effectiveTo,
          }),
      );

      await this.repository.audit(trx, {
        entity: 'tax_rate',
        entity_id: id,
        action: 'cancel',
        old_values: { rate_value: current.rate_value },
        new_values: { reopened_rate_id: previous },
        changed_by: actor,
      });
    });

    return (await this.repository.findRate(id)) as TaxRate;
  }

  /* ------------------------------ branch view --------------------- */

  async branchRates(
    branchId: string,
    asOf: string | undefined,
  ): Promise<{
    branch: BranchRow;
    as_of: string;
    groups: EffectiveGroupRate[];
  }> {
    const branch = await this.requireBranch(branchId);
    const date = asOf ?? (await this.repository.todayIn(branch.timezone_code));
    const groups = await this.repository.listGroups(false);
    const result: EffectiveGroupRate[] = [];

    for (const group of groups) {
      const base = {
        tax_group_id: group.id,
        tax_group_code: group.code,
        tax_group_name: group.name,
        tax_treatment: group.tax_treatment,
      };

      if (group.tax_treatment !== 'standard') {
        result.push({
          ...base,
          head_office_rate: null,
          branch_rate: null,
          effective_rate:
            group.tax_treatment === 'zero_rated' ? '0.0000' : null,
          source: 'treatment',
          branch_override_id: null,
        });
        continue;
      }

      const headOfficeRate = await this.repository.rateOn(
        group.id,
        branch.country_code,
        date,
      );
      const override = branch.is_head_office
        ? null
        : await this.repository.branchRateOn(branch.id, group.id, date);
      const effective = override?.rate_value ?? headOfficeRate;

      result.push({
        ...base,
        head_office_rate: headOfficeRate,
        branch_rate: override?.rate_value ?? null,
        effective_rate: effective,
        source: override
          ? 'branch'
          : headOfficeRate
            ? 'head_office'
            : 'missing',
        branch_override_id: override?.id ?? null,
      });
    }

    return { branch, as_of: date, groups: result };
  }

  /* ------------------------------ branch overrides ---------------- */

  async listOverrides(query: ListOverridesQueryDto): Promise<OverrideView[]> {
    const rows = await this.repository.listBranchRates({
      branch_id: query.branch_id,
      current_only: query.current_only ?? true,
    });
    const result: OverrideView[] = [];

    for (const row of rows) {
      const { today, ...rate } = row;
      const compareDate =
        rate.effective_from > today ? rate.effective_from : today;
      const headOfficeRate = await this.repository.rateOn(
        rate.tax_group_id,
        rate.country_code,
        compareDate,
      );

      result.push({
        ...rate,
        head_office_rate: headOfficeRate,
        difference:
          headOfficeRate === null
            ? null
            : new Decimal(rate.rate_value).minus(headOfficeRate).toFixed(4),
        status: rate.cancelled_at
          ? 'cancelled'
          : rate.effective_to !== null && rate.effective_to < today
            ? 'ended'
            : rate.effective_from > today
              ? 'scheduled'
              : 'active',
      });
    }

    return result;
  }

  async createOverride(
    branchId: string,
    dto: CreateBranchRateDto,
    actor: string,
  ): Promise<OverrideView> {
    const branch = await this.requireBranch(branchId);

    if (branch.is_head_office) {
      throw new UnprocessableEntityException({
        code: 'HEAD_OFFICE_USES_BASE_RATES',
        message:
          'The head office branch uses the head office rates; change them from the rates screen.',
      });
    }

    const id = await this.repository.knex.transaction(async (trx) => {
      const group = await this.lockStandardGroup(trx, dto.tax_group_id);
      const today = await this.repository.todayIn(branch.timezone_code, trx);

      this.assertNotPast(dto.effective_from, today);

      const live = await this.repository.liveBranchRates(
        trx,
        branch.id,
        group.id,
      );
      const open = this.assertNoOverlap(live, dto.effective_from);

      if (open) {
        await this.repository.updateBranchRate(trx, open.id, {
          effective_to: dayBefore(dto.effective_from),
        });
      }

      const headOfficeRate = await this.repository.rateOn(
        group.id,
        branch.country_code,
        dto.effective_from,
      );
      const data = {
        branch_id: branch.id,
        tax_group_id: group.id,
        rate_value: new Decimal(dto.rate_value).toFixed(4),
        effective_from: dto.effective_from,
        reason: dto.reason.trim(),
        created_by: actor,
      };
      const newId = await this.repository.insertBranchRate(trx, data);

      await this.repository.audit(trx, {
        entity: 'branch_rate',
        entity_id: newId,
        branch_id: branch.id,
        action: 'create',
        old_values: {
          head_office_rate: headOfficeRate,
          closed_override_id: open?.id ?? null,
        },
        new_values: { ...data, tax_group_code: group.code },
        changed_by: actor,
      });

      return newId;
    });

    return this.overrideView(id);
  }

  /*
   * Back to the head office rate: a scheduled override is cancelled;
   * an active one ends today (head office rate from tomorrow) and any
   * later scheduled override of the same group is cancelled too.
   */
  async endOverride(
    branchId: string,
    id: string,
    actor: string,
  ): Promise<OverrideView> {
    const branch = await this.requireBranch(branchId);
    const found = await this.repository.findBranchRate(id);

    if (!found || found.branch_id !== branch.id) {
      throw new NotFoundException({
        code: 'BRANCH_RATE_NOT_FOUND',
        message: 'Branch rate override was not found.',
      });
    }

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.lockGroup(trx, found.tax_group_id);

      const rate = (await this.repository.findBranchRate(
        id,
        trx,
      )) as BranchRate;
      const today = await this.repository.todayIn(branch.timezone_code, trx);

      if (rate.cancelled_at) {
        throw new ConflictException({
          code: 'BRANCH_RATE_ALREADY_CANCELLED',
          message: 'The override is already cancelled.',
        });
      }

      if (
        rate.ended_at ||
        (rate.effective_to !== null && rate.effective_to < today)
      ) {
        throw new ConflictException({
          code: 'BRANCH_RATE_ALREADY_ENDED',
          message: 'The override has already ended.',
        });
      }

      const live = await this.repository.liveBranchRates(
        trx,
        branch.id,
        rate.tax_group_id,
      );

      if (rate.effective_from > today) {
        await this.repository.updateBranchRate(trx, id, {
          cancelled_by: actor,
          cancelled_at: new Date(),
        });

        const reopened = await this.reopenPrevious(
          live,
          rate,
          (prevId, effectiveTo) =>
            this.repository.updateBranchRate(trx, prevId, {
              effective_to: effectiveTo,
            }),
        );

        await this.repository.audit(trx, {
          entity: 'branch_rate',
          entity_id: id,
          branch_id: branch.id,
          action: 'cancel',
          old_values: { rate_value: rate.rate_value },
          new_values: { reopened_override_id: reopened },
          changed_by: actor,
        });

        return;
      }

      const later = live.filter(
        (period) => period.effective_from > rate.effective_from,
      );

      for (const period of later) {
        await this.repository.updateBranchRate(trx, period.id, {
          cancelled_by: actor,
          cancelled_at: new Date(),
        });
      }

      await this.repository.updateBranchRate(trx, id, {
        effective_to: today,
        ended_by: actor,
        ended_at: new Date(),
      });
      await this.repository.audit(trx, {
        entity: 'branch_rate',
        entity_id: id,
        branch_id: branch.id,
        action: 'end',
        old_values: { effective_to: rate.effective_to },
        new_values: {
          effective_to: today,
          cancelled_later_ids: later.map((period) => period.id),
        },
        changed_by: actor,
      });
    });

    return this.overrideView(id);
  }

  /* ------------------------------ helpers ------------------------- */

  private async overrideView(id: string): Promise<OverrideView> {
    const rate = (await this.repository.findBranchRate(id)) as BranchRate;
    const rows = await this.listOverrides({
      branch_id: rate.branch_id,
      current_only: false,
    });

    return rows.find((row) => row.id === id) as OverrideView;
  }

  private async requireHeadOffice(): Promise<BranchRow> {
    const headOffice = await this.repository.findHeadOffice();

    if (!headOffice) {
      throw new ConflictException({
        code: 'HEAD_OFFICE_MISSING',
        message: 'The restaurant has no head office branch.',
      });
    }

    return headOffice;
  }

  private async requireBranch(id: string): Promise<BranchRow> {
    const branch = await this.repository.findBranch(id);

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    return branch;
  }

  private async lockStandardGroup(
    trx: Knex.Transaction,
    id: string,
  ): Promise<TaxGroup> {
    const group = await this.repository.lockGroup(trx, id);

    if (!group) throw groupNotFound();

    if (!group.is_active) {
      throw new UnprocessableEntityException({
        code: 'TAX_GROUP_INACTIVE',
        message: 'The tax group is inactive.',
      });
    }

    if (group.tax_treatment !== 'standard') {
      throw new UnprocessableEntityException({
        code: 'RATES_NOT_ALLOWED_FOR_TREATMENT',
        message: `Groups of type ${group.tax_treatment} have no rates.`,
      });
    }

    return group;
  }

  private assertNotPast(effectiveFrom: string, today: string): void {
    if (effectiveFrom < today) {
      throw new UnprocessableEntityException({
        code: 'EFFECTIVE_DATE_IN_PAST',
        message: 'effective_from cannot be before today.',
        today,
      });
    }
  }

  /*
   * A new period may only start after every live period started.
   * Returns the open period that must be closed the day before.
   */
  private assertNoOverlap(
    live: LivePeriod[],
    effectiveFrom: string,
  ): LivePeriod | undefined {
    const conflict = live.find(
      (period) =>
        period.effective_from >= effectiveFrom ||
        (period.effective_to !== null && period.effective_to >= effectiveFrom),
    );

    if (conflict) {
      throw new ConflictException({
        code: 'TAX_RATE_PERIOD_OVERLAP',
        message:
          'Another rate already starts on or after this date. Cancel it first.',
        conflicting_id: conflict.id,
        conflicting_from: conflict.effective_from,
      });
    }

    return live.find((period) => period.effective_to === null);
  }

  /*
   * After cancelling a scheduled period, the one that was closed the day
   * before it starts takes over its days: opened again when the
   * cancelled period was the latest, or extended to its end when it was
   * in the middle (A → B → C, B cancelled → A runs until C starts), so
   * no day is left without a rate.
   */
  private async reopenPrevious(
    live: LivePeriod[],
    cancelled: { effective_from: string; effective_to: string | null },
    reopen: (id: string, effectiveTo: string | null) => Promise<void>,
  ): Promise<string | null> {
    const previous = live.find(
      (period) => period.effective_to === dayBefore(cancelled.effective_from),
    );

    if (!previous) return null;

    await reopen(previous.id, cancelled.effective_to);

    return previous.id;
  }
}
