import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { BookAccessService } from '../books/book-access.service';
import { isValidDate } from '../fiscal/fiscal-calendar';

import type {
  SetReturnClassesDto,
  SetSpecialTagsDto,
  SpecialGroupDto,
  SpecialRateDto,
  SpecialTagsQueryDto,
  UpdateSpecialGroupDto,
} from './dto/tax-setup.dto';
import { TaxEngineRepository } from './tax-engine.repository';
import type {
  ItemSearchRow,
  ReturnClassRow,
  SpecialGroupRow,
  SpecialRateRow,
} from './tax-engine.repository';

const MANAGE = 'acc.tax-setup.manage';

function bad(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): UnprocessableEntityException {
  return new UnprocessableEntityException({ code, message, ...extra });
}

export interface ReturnClassesView {
  /* every tax group of the system with how it is reported now */
  items: {
    tax_group_code: string;
    name: string | null;
    tax_treatment: string;
    return_class: string | null;
    effective_class: string;
    note: string | null;
  }[];
}

/*
 * Setup the return needs from the owner: how each tax group is reported
 * (standard / zero-rated / export / non-taxable / exempt) and the
 * special-tax groups with their rates and the items tagged with them.
 */
@Injectable()
export class TaxSetupService {
  constructor(
    private readonly repository: TaxEngineRepository,
    private readonly access: BookAccessService,
  ) {}

  /* ------------------------------ return classes ---------------------- */

  async returnClasses(): Promise<ReturnClassesView> {
    const [groups, classes] = await Promise.all([
      this.repository.taxGroupCodes(),
      this.repository.listReturnClasses(),
    ]);
    const byCode = new Map<string, ReturnClassRow>(
      classes.map((c) => [c.tax_group_code, c]),
    );

    return {
      items: groups.map((g) => {
        const mapped = byCode.get(g.code);

        return {
          tax_group_code: g.code,
          name: g.name,
          tax_treatment: g.tax_treatment,
          return_class: mapped?.return_class ?? null,
          effective_class: mapped?.return_class ?? g.tax_treatment,
          note: mapped?.note ?? null,
        };
      }),
    };
  }

  async setReturnClasses(
    dto: SetReturnClassesDto,
    user: AuthenticatedUserContext,
  ): Promise<ReturnClassesView> {
    this.assertManage(user);

    const groups = new Map(
      (await this.repository.taxGroupCodes()).map((g) => [
        g.code,
        g.tax_treatment,
      ]),
    );

    for (const item of dto.items) {
      const treatment = groups.get(item.tax_group_code);

      if (treatment === undefined) {
        throw bad(
          'TAX_GROUP_NOT_FOUND',
          `Tax group ${item.tax_group_code} does not exist.`,
        );
      }

      /* a taxable group cannot be reported as zero-rated / exempt / export from here: change the tax group itself */
      if (
        item.return_class &&
        treatment === 'standard' &&
        item.return_class !== 'standard'
      ) {
        throw bad(
          'CLASS_CONTRADICTS_TREATMENT',
          `Tax group ${item.tax_group_code} charges tax; it cannot be reported as ${item.return_class}.`,
        );
      }
    }

    await this.repository.transaction(async (trx) => {
      for (const item of dto.items) {
        await this.repository.setReturnClass(
          trx,
          item.tax_group_code,
          item.return_class ?? null,
          item.note ?? null,
          user.claims.sub,
        );
      }
    });

    return this.returnClasses();
  }

  /* ------------------------------ special groups ---------------------- */

  listGroups(): Promise<
    (SpecialGroupRow & { rate: string | null; rate_from: string | null })[]
  > {
    return this.repository.listSpecialGroups();
  }

  async getGroup(
    id: string,
  ): Promise<{ group: SpecialGroupRow; rates: SpecialRateRow[] }> {
    const group = await this.mustGroup(id);

    return { group, rates: await this.repository.specialRates(id) };
  }

  async createGroup(
    dto: SpecialGroupDto,
    user: AuthenticatedUserContext,
  ): Promise<{ group: SpecialGroupRow; rates: SpecialRateRow[] }> {
    this.assertManage(user);

    if (!isValidDate(dto.effective_from))
      throw bad('INVALID_DATE', 'effective_from must be a real date.');

    if (dto.calc_method === 'specific' && !dto.unit) {
      throw bad(
        'UNIT_REQUIRED',
        'A specific rate (amount per unit) needs the unit.',
      );
    }

    if (dto.calc_method === 'ad_valorem' && Number(dto.rate_value) > 100) {
      throw bad(
        'INVALID_RATE',
        'An ad valorem rate is a percent between 0 and 100.',
      );
    }

    if (await this.repository.findSpecialGroupByCode(dto.code)) {
      throw new ConflictException({
        code: 'SPECIAL_GROUP_EXISTS',
        message: 'A special-tax group with this code exists.',
      });
    }

    const id = await this.repository.transaction(async (trx) => {
      const group = await this.repository.insertSpecialGroup(trx, {
        code: dto.code,
        name_ar: dto.name_ar,
        name_en: dto.name_en,
        calc_method: dto.calc_method,
        unit: dto.calc_method === 'specific' ? (dto.unit ?? null) : null,
        country_code: dto.country_code ?? 'JO',
        notes: dto.notes ?? null,
        created_by: user.claims.sub,
      });

      await this.repository.insertSpecialRate(trx, {
        group_id: group.id,
        rate_value: dto.rate_value,
        effective_from: dto.effective_from,
        reference: dto.reference ?? null,
        created_by: user.claims.sub,
      });

      return group.id;
    });

    return this.getGroup(id);
  }

  async updateGroup(
    id: string,
    dto: UpdateSpecialGroupDto,
    user: AuthenticatedUserContext,
  ): Promise<{ group: SpecialGroupRow; rates: SpecialRateRow[] }> {
    this.assertManage(user);

    const group = await this.mustGroup(id);

    if (dto.unit !== undefined && group.calc_method !== 'specific') {
      throw bad('UNIT_NOT_ALLOWED', 'Only a specific-rate group has a unit.');
    }

    await this.repository.transaction((trx) =>
      this.repository.updateSpecialGroup(trx, id, {
        ...dto,
        updated_by: user.claims.sub,
      }),
    );

    return this.getGroup(id);
  }

  async addRate(
    id: string,
    dto: SpecialRateDto,
    user: AuthenticatedUserContext,
  ): Promise<{ group: SpecialGroupRow; rates: SpecialRateRow[] }> {
    this.assertManage(user);

    const group = await this.mustGroup(id);

    if (!isValidDate(dto.effective_from))
      throw bad('INVALID_DATE', 'effective_from must be a real date.');

    if (group.calc_method === 'ad_valorem' && Number(dto.rate_value) > 100) {
      throw bad(
        'INVALID_RATE',
        'An ad valorem rate is a percent between 0 and 100.',
      );
    }

    await this.repository.transaction(async (trx) => {
      const rates = await this.repository.specialRates(id, trx);

      if (
        rates.some(
          (r) => String(r.effective_from).slice(0, 10) === dto.effective_from,
        )
      ) {
        throw new ConflictException({
          code: 'RATE_ALREADY_EXISTS',
          message: 'A rate already starts on that date.',
        });
      }

      await this.repository.closeOpenSpecialRate(trx, id, dto.effective_from);
      await this.repository.insertSpecialRate(trx, {
        group_id: id,
        rate_value: dto.rate_value,
        effective_from: dto.effective_from,
        reference: dto.reference ?? null,
        created_by: user.claims.sub,
      });
    });

    return this.getGroup(id);
  }

  /* ------------------------------ tags -------------------------------- */

  async listTags(query: SpecialTagsQueryDto): Promise<{
    items: ItemSearchRow[];
    total: number;
    page: number;
    page_size: number;
  }> {
    const page = Math.max(1, Number(query.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Number(query.page_size ?? 50)));
    const result = await this.repository.listTags({
      scope: query.scope,
      special_group_id: query.special_group_id,
      state: query.state,
      q: query.q,
      limit: pageSize,
      offset: (page - 1) * pageSize,
    });

    return { ...result, page, page_size: pageSize };
  }

  async setTags(
    dto: SetSpecialTagsDto,
    user: AuthenticatedUserContext,
  ): Promise<{ updated: number }> {
    this.assertManage(user);

    const ids = [...new Set(dto.item_ids)];
    const existing = await this.repository.existingItemIds(dto.scope, ids);
    const missing = ids.filter((id) => !existing.has(id));

    if (missing.length > 0) {
      throw bad('ITEM_NOT_FOUND', 'Some items do not exist.', {
        item_ids: missing,
      });
    }

    if (dto.special_group_id) {
      const group = await this.repository.findSpecialGroup(
        dto.special_group_id,
      );

      if (!group || !group.is_active)
        throw bad(
          'SPECIAL_GROUP_NOT_FOUND',
          'The special-tax group does not exist or is inactive.',
        );
    }

    await this.repository.transaction((trx) =>
      this.repository.setTags(
        trx,
        dto.scope,
        ids,
        dto.special_group_id ?? null,
        user.claims.sub,
      ),
    );

    return { updated: ids.length };
  }

  /* ------------------------------ settings ---------------------------- */

  async settings(): Promise<{ enforce_period_lock: boolean }> {
    return { enforce_period_lock: await this.repository.enforceLocks() };
  }

  async updateSettings(
    value: boolean,
    user: AuthenticatedUserContext,
  ): Promise<{ enforce_period_lock: boolean }> {
    this.assertManage(user);
    await this.repository.setEnforceLocks(value, user.claims.sub);

    return this.settings();
  }

  /* ------------------------------ helpers ----------------------------- */

  private assertManage(user: AuthenticatedUserContext): void {
    if (!this.access.isRestaurantWide(user, MANAGE)) {
      throw new ForbiddenException({
        code: 'SCOPE_OUT_OF_BOUNDS',
        message: 'Tax return setup needs restaurant-wide access.',
      });
    }
  }

  private async mustGroup(id: string): Promise<SpecialGroupRow> {
    const group = await this.repository.findSpecialGroup(id);

    if (!group)
      throw new NotFoundException({
        code: 'SPECIAL_GROUP_NOT_FOUND',
        message: 'Special-tax group was not found.',
      });

    return group;
  }
}
