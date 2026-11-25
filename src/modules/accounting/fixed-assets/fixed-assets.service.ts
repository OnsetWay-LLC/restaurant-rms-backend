import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { AuditLogService } from '../../system-tools/audit/audit-log.service';

import { BooksService } from '../books/books.service';
import { CostCenterTagsService } from '../cost-centers/cost-center-tags.service';
import { PostingService } from '../journal-entries/posting.service';
import { AccScopeService } from '../n7/n7-scope.service';
import {
  addMonths,
  invalid,
  monthStart,
  pageOf,
  parseAmount,
} from '../n7/n7.common';
import type { PageResult } from '../n7/n7.common';
import { toCsv } from '../reports/ledger-csv';
import { FiscalService } from '../fiscal/fiscal.service';

import { buildSchedule } from './depreciation.calc';
import type {
  AdjustAssetCostDto,
  CreateFaCategoryDto,
  CreateFixedAssetDto,
  ForecastReportQueryDto,
  ListFaCategoriesQueryDto,
  ListFixedAssetsQueryDto,
  RegisterReportQueryDto,
  UpdateFaCategoryDto,
  UpdateFaSettingsDto,
  UpdateFixedAssetDto,
} from './dto/fixed-assets.dto';
import { FixedAssetsRepository } from './fixed-assets.repository';
import type { AccountCheckRow } from './fixed-assets.repository';
import type {
  FaCategory,
  FaSettings,
  FixedAssetDetail,
  FixedAssetView,
  ForecastRow,
  RegisterReport,
  ScheduleRowView,
} from './fixed-assets.types';

const SOURCE_MODULE = 'acc_fixed_assets';

/*
 * Checks one account used by a category / asset / disposal: it exists,
 * belongs to the book, is active and postable, and has one of the types.
 */
export function checkAccount(
  rows: AccountCheckRow[],
  accountId: string,
  bookId: string,
  types: string[] | null,
  label: string,
): void {
  const row = rows.find((item) => item.id === accountId);

  if (!row) {
    throw new NotFoundException({
      code: 'ACCOUNT_NOT_FOUND',
      message: `${label} account was not found.`,
    });
  }

  if (row.book_branch_id !== bookId) {
    throw invalid(
      'FA_ACCOUNT_OTHER_BOOK',
      `${label} account belongs to another branch book.`,
    );
  }

  if (!row.is_active || !row.is_postable) {
    throw invalid(
      'ACCOUNT_NOT_POSTABLE',
      `${label} account must be an active leaf account.`,
    );
  }

  if (types && !types.includes(row.account_type)) {
    throw invalid(
      'FA_ACCOUNT_WRONG_TYPE',
      `${label} account has the wrong type.`,
      {
        expected: types,
      },
    );
  }
}

/*
 * FR-ACC-023 - fixed asset register: categories (carry the accounts),
 * assets, schedule, cost adjustments and reports. Depreciation runs and
 * disposals are in their own services.
 */
@Injectable()
export class FixedAssetsService {
  constructor(
    private readonly repository: FixedAssetsRepository,
    private readonly scope: AccScopeService,
    private readonly booksService: BooksService,
    private readonly posting: PostingService,
    private readonly tags: CostCenterTagsService,
    private readonly fiscalService: FiscalService,
    private readonly auditLog: AuditLogService,
  ) {}

  /* ------------------------------ settings ------------------------------ */

  getSettings(): Promise<FaSettings> {
    return this.repository.getSettings();
  }

  async updateSettings(
    dto: UpdateFaSettingsDto,
    user: AuthenticatedUserContext,
  ): Promise<FaSettings> {
    if (!this.scope.isRestaurantWide(user, 'acc.fixed_asset.depreciate')) {
      throw invalid(
        'FA_SETTINGS_SCOPE',
        'Settings need a restaurant-wide role.',
      );
    }

    const data: Record<string, unknown> = {};

    if (dto.depreciation_job_enabled !== undefined) {
      data.depreciation_job_enabled = dto.depreciation_job_enabled;
    }

    if (dto.detail_policy !== undefined) data.detail_policy = dto.detail_policy;
    if (dto.job_day !== undefined) data.job_day = dto.job_day;

    if (Object.keys(data).length > 0) {
      await this.repository.updateSettings(data, user.claims.sub);
    }

    return this.repository.getSettings();
  }

  /* ----------------------------- categories ----------------------------- */

  async listCategories(
    query: ListFaCategoriesQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<FaCategory[]> {
    const books = await this.scope.readableBookIds(
      user,
      'acc.fixed_asset.view',
    );

    return this.repository.listCategories(books, query.book_branch_id);
  }

  async createCategory(
    dto: CreateFaCategoryDto,
    user: AuthenticatedUserContext,
  ): Promise<FaCategory> {
    await this.scope.assertWrite(
      user,
      'acc.fixed_asset.configure',
      dto.book_branch_id,
    );
    await this.booksService.getBook(dto.book_branch_id);
    await this.assertCategoryAccounts(dto.book_branch_id, dto);

    try {
      return await this.repository.insertCategory({
        book_branch_id: dto.book_branch_id,
        code: dto.code.trim(),
        name_ar: dto.name_ar.trim(),
        name_en: dto.name_en?.trim() ?? null,
        default_method: dto.default_method ?? 'straight_line',
        default_life_months: dto.default_life_months ?? 60,
        asset_account_id: dto.asset_account_id,
        accumulated_account_id: dto.accumulated_account_id,
        expense_account_id: dto.expense_account_id,
        gain_loss_account_id: dto.gain_loss_account_id ?? null,
        created_by: user.claims.sub,
      });
    } catch (error) {
      if (String(error).includes('uq_acc_fa_cat_code')) {
        throw new ConflictException({
          code: 'FA_CATEGORY_CODE_DUPLICATE',
          message: 'A category with this code already exists in the book.',
        });
      }

      throw error;
    }
  }

  async updateCategory(
    id: string,
    dto: UpdateFaCategoryDto,
    user: AuthenticatedUserContext,
  ): Promise<FaCategory> {
    const current = await this.mustFindCategory(id);

    await this.scope.assertWrite(
      user,
      'acc.fixed_asset.configure',
      current.book_branch_id,
    );

    const accountChange =
      dto.asset_account_id !== undefined ||
      dto.accumulated_account_id !== undefined ||
      dto.expense_account_id !== undefined;

    if (
      accountChange &&
      (await this.repository.categoryHasPostedDepreciation(id))
    ) {
      throw new ConflictException({
        code: 'FA_CATEGORY_ACCOUNTS_LOCKED',
        message:
          'The accounts cannot change after depreciation was posted for this category.',
      });
    }

    await this.assertCategoryAccounts(current.book_branch_id, dto);

    const data: Record<string, unknown> = {
      updated_at: new Date(),
      updated_by: user.claims.sub,
    };
    const copy: Array<keyof UpdateFaCategoryDto> = [
      'name_ar',
      'name_en',
      'default_method',
      'default_life_months',
      'asset_account_id',
      'accumulated_account_id',
      'expense_account_id',
      'gain_loss_account_id',
      'is_active',
    ];

    for (const key of copy) {
      if (dto[key] !== undefined) data[key] = dto[key];
    }

    return this.repository.updateCategory(id, data);
  }

  /* -------------------------------- assets ------------------------------- */

  async list(
    query: ListFixedAssetsQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<PageResult<FixedAssetView>> {
    const books = await this.scope.readableBookIds(
      user,
      'acc.fixed_asset.view',
    );
    const paging = pageOf(query.page, query.limit);
    const result = await this.repository.listAssets({
      book_ids: books,
      branch_id: query.branch_id,
      category_id: query.category_id,
      status: query.status,
      q: query.q,
      limit: paging.limit,
      offset: paging.offset,
    });

    return { ...result, page: paging.page, limit: paging.limit };
  }

  async get(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<FixedAssetDetail> {
    const view = await this.repository.findAssetView(id);

    if (!view) {
      throw this.notFound();
    }

    await this.scope.assertRead(user, 'acc.fixed_asset.view', view.branch_id);

    const [schedule, events, disposals] = await Promise.all([
      this.repository.listSchedule(id),
      this.repository.listEvents(id),
      this.repository.listDisposalsOfAsset(id),
    ]);

    return { ...view, schedule, events, disposals };
  }

  async schedule(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<ScheduleRowView[]> {
    const asset = await this.repository.findAsset(id);

    if (!asset) throw this.notFound();

    await this.scope.assertRead(user, 'acc.fixed_asset.view', asset.branch_id);

    return this.repository.listSchedule(id);
  }

  async create(
    dto: CreateFixedAssetDto,
    user: AuthenticatedUserContext,
  ): Promise<FixedAssetDetail> {
    await this.scope.assertWrite(user, 'acc.fixed_asset.create', dto.branch_id);
    await this.booksService.getBook(dto.branch_id);

    const category = await this.mustFindCategory(dto.category_id);

    if (category.book_branch_id !== dto.branch_id) {
      throw invalid(
        'FA_CATEGORY_BOOK_MISMATCH',
        'The category belongs to another branch book.',
      );
    }

    if (!category.is_active) {
      throw invalid('FA_CATEGORY_INACTIVE', 'The category is inactive.');
    }

    const cost = parseAmount(dto.acquisition_cost, 'acquisition_cost');
    const salvage = parseAmount(
      dto.salvage_value ?? '0',
      'salvage_value',
      true,
    );

    if (salvage.gte(cost)) {
      throw invalid(
        'FA_SALVAGE_TOO_HIGH',
        'The salvage value must be less than the cost.',
      );
    }

    const inService = dto.in_service_date ?? dto.acquisition_date;

    if (inService < dto.acquisition_date) {
      throw invalid(
        'FA_IN_SERVICE_BEFORE_ACQUISITION',
        'in_service_date cannot be before acquisition_date.',
      );
    }

    if (dto.cost_center_id) {
      await this.tags.assertUsable(dto.cost_center_id, dto.branch_id);
    }

    if (dto.acquisition_posting) {
      checkAccount(
        await this.repository.findAccounts([
          dto.acquisition_posting.offset_account_id,
        ]),
        dto.acquisition_posting.offset_account_id,
        dto.branch_id,
        null,
        'Offset',
      );
    }

    const life = dto.useful_life_months ?? category.default_life_months;
    const method = dto.depreciation_method ?? category.default_method;
    const factor = dto.declining_factor ?? '2';

    if (new Decimal(factor).lte(0) || new Decimal(factor).gt(5)) {
      throw invalid(
        'FA_INVALID_FACTOR',
        'declining_factor must be between 0.1 and 5.',
      );
    }

    const assetId = await this.repository.transaction(async (trx) => {
      const asset = await this.repository.insertAsset(trx, {
        asset_number: await this.repository.nextAssetNumber(trx),
        branch_id: dto.branch_id,
        category_id: dto.category_id,
        name: dto.name.trim(),
        description: dto.description ?? null,
        serial_no: dto.serial_no ?? null,
        reference: dto.reference ?? null,
        acquisition_date: dto.acquisition_date,
        in_service_date: inService,
        acquisition_cost: cost.toFixed(4),
        salvage_value: salvage.toFixed(4),
        useful_life_months: life,
        depreciation_method: method,
        declining_factor: factor,
        cost_center_id: dto.cost_center_id ?? null,
        created_by: user.claims.sub,
      });

      await this.repository.insertSchedule(
        trx,
        asset.id,
        buildSchedule({
          cost: asset.acquisition_cost,
          salvage_value: asset.salvage_value,
          opening_accumulated: '0',
          months: life,
          start_month: monthStart(inService),
          method,
          declining_factor: factor,
          first_seq: 1,
        }),
      );

      let entryId: string | null = null;

      if (dto.acquisition_posting) {
        const entry = await this.posting.postEntry(
          trx,
          {
            entry_date: dto.acquisition_date,
            entry_type: 'manual',
            description: `Acquisition of ${asset.asset_number} ${asset.name}`,
            source_module: SOURCE_MODULE,
            source_event_id: `acq:${asset.id}`,
            amounts_in: 'branch_currency',
            lines: [
              {
                account_id: category.asset_account_id,
                branch_id: dto.branch_id,
                debit: cost.toFixed(4),
              },
              {
                account_id: dto.acquisition_posting.offset_account_id,
                branch_id: dto.branch_id,
                credit: cost.toFixed(4),
              },
            ],
          },
          user.claims.sub,
        );

        entryId = entry.id;

        await this.repository.updateAsset(trx, asset.id, {
          acquisition_entry_id: entryId,
        });
      }

      await this.repository.insertEvent(
        trx,
        asset.id,
        'created',
        { cost: asset.acquisition_cost, life, method },
        user.claims.sub,
        entryId,
      );

      return asset.id;
    });

    await this.auditLog.record({
      module: 'ACC',
      action: 'fixed_asset.create',
      entityType: 'fixed_asset',
      entityId: assetId,
      actorUserId: user.claims.sub,
      branchId: dto.branch_id,
      after: { cost: cost.toFixed(4), life, method },
    });

    return this.get(assetId, user);
  }

  async update(
    id: string,
    dto: UpdateFixedAssetDto,
    user: AuthenticatedUserContext,
  ): Promise<FixedAssetDetail> {
    const current = await this.repository.findAsset(id);

    if (!current) throw this.notFound();

    await this.scope.assertWrite(
      user,
      'acc.fixed_asset.update',
      current.branch_id,
    );

    const financial =
      dto.acquisition_cost !== undefined ||
      dto.salvage_value !== undefined ||
      dto.useful_life_months !== undefined ||
      dto.depreciation_method !== undefined ||
      dto.declining_factor !== undefined ||
      dto.in_service_date !== undefined ||
      dto.acquisition_date !== undefined;

    if (dto.cost_center_id) {
      await this.tags.assertUsable(dto.cost_center_id, current.branch_id);
    }

    await this.repository.transaction(async (trx) => {
      const asset = await this.repository.findAsset(id, trx, true);

      if (!asset) throw this.notFound();

      if (asset.status === 'disposed' || asset.status === 'disposal_pending') {
        throw new ConflictException({
          code: 'FA_NOT_EDITABLE',
          message:
            'A disposed asset or one waiting for disposal approval cannot be edited.',
        });
      }

      const data: Record<string, unknown> = { updated_by: user.claims.sub };

      if (dto.name !== undefined) data.name = dto.name.trim();
      if (dto.description !== undefined) data.description = dto.description;
      if (dto.serial_no !== undefined) data.serial_no = dto.serial_no;
      if (dto.reference !== undefined) data.reference = dto.reference;
      if (dto.cost_center_id !== undefined)
        data.cost_center_id = dto.cost_center_id;

      if (financial) {
        if (
          (await this.repository.hasPostedDepreciation(id, trx)) ||
          asset.acquisition_entry_id !== null
        ) {
          throw new ConflictException({
            code: 'FA_EDIT_LOCKED_AFTER_DEPRECIATION',
            message:
              'Cost, method, life and dates cannot change after depreciation or the acquisition entry was posted. Use the cost adjustment action.',
          });
        }

        const cost = parseAmount(
          dto.acquisition_cost ?? asset.acquisition_cost,
          'acquisition_cost',
        );
        const salvage = parseAmount(
          dto.salvage_value ?? asset.salvage_value,
          'salvage_value',
          true,
        );

        if (salvage.gte(cost)) {
          throw invalid(
            'FA_SALVAGE_TOO_HIGH',
            'The salvage value must be less than the cost.',
          );
        }

        const acquisitionDate = dto.acquisition_date ?? asset.acquisition_date;
        const inService = dto.in_service_date ?? asset.in_service_date;

        if (inService < acquisitionDate) {
          throw invalid(
            'FA_IN_SERVICE_BEFORE_ACQUISITION',
            'in_service_date cannot be before acquisition_date.',
          );
        }

        const life = dto.useful_life_months ?? asset.useful_life_months;
        const method = dto.depreciation_method ?? asset.depreciation_method;
        const factor = dto.declining_factor ?? asset.declining_factor;

        data.acquisition_cost = cost.toFixed(4);
        data.salvage_value = salvage.toFixed(4);
        data.acquisition_date = acquisitionDate;
        data.in_service_date = inService;
        data.useful_life_months = life;
        data.depreciation_method = method;
        data.declining_factor = factor;

        await this.repository.cancelPlanned(trx, id);
        await this.repository.insertSchedule(
          trx,
          id,
          buildSchedule({
            cost: cost.toFixed(4),
            salvage_value: salvage.toFixed(4),
            opening_accumulated: '0',
            months: life,
            start_month: monthStart(inService),
            method,
            declining_factor: factor,
            first_seq: 1,
          }),
        );
      }

      await this.repository.updateAsset(trx, id, data);
      await this.repository.insertEvent(
        trx,
        id,
        'updated',
        { fields: Object.keys(data) },
        user.claims.sub,
      );
    });

    await this.auditLog.record({
      module: 'ACC',
      action: 'fixed_asset.update',
      entityType: 'fixed_asset',
      entityId: id,
      actorUserId: user.claims.sub,
      branchId: current.branch_id,
      details: { financial },
    });

    return this.get(id, user);
  }

  /*
   * BR-ACC-08 - the documented way to change the cost after depreciation
   * started: a cost increase (improvement) with its own entry; the rest of
   * the schedule is recalculated over the remaining months.
   */
  async adjustCost(
    id: string,
    dto: AdjustAssetCostDto,
    user: AuthenticatedUserContext,
  ): Promise<FixedAssetDetail> {
    const current = await this.repository.findAsset(id);

    if (!current) throw this.notFound();

    await this.scope.assertWrite(
      user,
      'acc.fixed_asset.update',
      current.branch_id,
    );

    const amount = parseAmount(dto.amount, 'amount');
    const category = await this.mustFindCategory(current.category_id);

    checkAccount(
      await this.repository.findAccounts([dto.offset_account_id]),
      dto.offset_account_id,
      current.branch_id,
      null,
      'Offset',
    );

    await this.repository.transaction(async (trx) => {
      const asset = await this.repository.findAsset(id, trx, true);

      if (!asset) throw this.notFound();

      if (asset.status !== 'active' && asset.status !== 'fully_depreciated') {
        throw new ConflictException({
          code: 'FA_NOT_EDITABLE',
          message: 'Only an active asset can be adjusted.',
        });
      }

      const remaining = await this.repository.countPlanned(trx, id);

      if (remaining === 0) {
        throw invalid(
          'FA_NO_REMAINING_LIFE',
          'The asset has no remaining schedule months. Extend its life first with a new asset or a disposal.',
        );
      }

      const first = await trx('acc_fa_depreciation_schedule')
        .withSchema('app')
        .where({ asset_id: id, status: 'planned' })
        .orderBy('period_month')
        .first<{ period_month: string } | undefined>('period_month');
      const last = await this.repository.lastPostedMonth(trx, id);
      const startMonth = first?.period_month ?? monthStart(dto.effective_date);
      const entry = await this.posting.postEntry(
        trx,
        {
          entry_date: dto.effective_date,
          entry_type: 'manual',
          description: `Cost adjustment ${asset.asset_number}: ${dto.reason}`,
          source_module: SOURCE_MODULE,
          source_event_id: `adj:${asset.id}:${new Date().toISOString()}`,
          amounts_in: 'branch_currency',
          lines: [
            {
              account_id: category.asset_account_id,
              branch_id: asset.branch_id,
              debit: amount.toFixed(4),
            },
            {
              account_id: dto.offset_account_id,
              branch_id: asset.branch_id,
              credit: amount.toFixed(4),
            },
          ],
        },
        user.claims.sub,
      );
      const newCost = new Decimal(asset.acquisition_cost).plus(amount);

      await this.repository.cancelPlanned(trx, id);
      await this.repository.insertSchedule(
        trx,
        id,
        buildSchedule({
          cost: newCost.toFixed(4),
          salvage_value: asset.salvage_value,
          opening_accumulated: asset.accumulated_depreciation,
          months: remaining,
          start_month: startMonth,
          method: asset.depreciation_method,
          declining_factor: asset.declining_factor,
          first_seq: (last?.seq ?? 0) + 1,
        }),
      );
      await this.repository.updateAsset(trx, id, {
        acquisition_cost: newCost.toFixed(4),
        status: 'active',
        updated_by: user.claims.sub,
      });
      await this.repository.insertEvent(
        trx,
        id,
        'cost_adjusted',
        {
          amount: amount.toFixed(4),
          reason: dto.reason,
          new_cost: newCost.toFixed(4),
        },
        user.claims.sub,
        entry.id,
      );
    });

    await this.auditLog.record({
      module: 'ACC',
      action: 'fixed_asset.adjust_cost',
      entityType: 'fixed_asset',
      entityId: id,
      actorUserId: user.claims.sub,
      branchId: current.branch_id,
      details: { amount: amount.toFixed(4), reason: dto.reason },
    });

    return this.get(id, user);
  }

  /* -------------------------------- reports ------------------------------- */

  async register(
    query: RegisterReportQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<RegisterReport> {
    const books = await this.scope.readableBookIds(
      user,
      'acc.fixed_asset.view',
    );
    const asOf = query.as_of ?? (await this.fiscalService.today());
    const items = await this.repository.register(
      books,
      asOf,
      query.branch_id ?? null,
      query.category_id ?? null,
    );
    const total = (
      key: 'cost' | 'accumulated_as_of' | 'book_value_as_of',
    ): string =>
      items.reduce((sum, row) => sum.plus(row[key]), new Decimal(0)).toFixed(4);

    return {
      as_of: asOf,
      items,
      totals: {
        cost: total('cost'),
        accumulated: total('accumulated_as_of'),
        book_value: total('book_value_as_of'),
      },
    };
  }

  async registerCsv(
    query: RegisterReportQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<{ filename: string; csv: string }> {
    const report = await this.register(query, user);

    return {
      filename: `fixed-assets_${report.as_of}.csv`,
      csv: toCsv(
        [
          'asset_number',
          'name',
          'branch',
          'category',
          'acquisition_date',
          'status',
          'cost',
          'accumulated',
          'book_value',
        ],
        [
          ...report.items.map((row) => [
            row.asset_number,
            row.name,
            row.branch_name,
            row.category_code,
            row.acquisition_date,
            row.status,
            Number(row.cost),
            Number(row.accumulated_as_of),
            Number(row.book_value_as_of),
          ]),
          [
            'TOTAL',
            null,
            null,
            null,
            null,
            null,
            Number(report.totals.cost),
            Number(report.totals.accumulated),
            Number(report.totals.book_value),
          ],
        ],
      ),
    };
  }

  async forecast(
    query: ForecastReportQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<ForecastRow[]> {
    const books = await this.scope.readableBookIds(
      user,
      'acc.fixed_asset.view',
    );
    const today = await this.fiscalService.today();
    const from = monthStart(query.from_month ?? today);
    const to = monthStart(query.to_month ?? addMonths(from, 11));

    return this.repository.forecast(books, from, to, query.branch_id ?? null);
  }

  /* -------------------------------- helpers ------------------------------- */

  private async mustFindCategory(id: string): Promise<FaCategory> {
    const row = await this.repository.findCategory(id);

    if (!row) {
      throw new NotFoundException({
        code: 'FA_CATEGORY_NOT_FOUND',
        message: 'Category was not found.',
      });
    }

    return row;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'FIXED_ASSET_NOT_FOUND',
      message: 'Fixed asset was not found.',
    });
  }

  private async assertCategoryAccounts(
    bookId: string,
    dto: {
      asset_account_id?: string;
      accumulated_account_id?: string;
      expense_account_id?: string;
      gain_loss_account_id?: string;
    },
  ): Promise<void> {
    const ids = [
      dto.asset_account_id,
      dto.accumulated_account_id,
      dto.expense_account_id,
      dto.gain_loss_account_id,
    ].filter((value): value is string => typeof value === 'string');

    if (ids.length === 0) return;

    const rows = await this.repository.findAccounts(ids);

    if (dto.asset_account_id) {
      checkAccount(rows, dto.asset_account_id, bookId, ['asset'], 'Asset');
    }

    if (dto.accumulated_account_id) {
      checkAccount(
        rows,
        dto.accumulated_account_id,
        bookId,
        ['asset'],
        'Accumulated depreciation',
      );
    }

    if (dto.expense_account_id) {
      checkAccount(
        rows,
        dto.expense_account_id,
        bookId,
        ['expense'],
        'Depreciation expense',
      );
    }

    if (dto.gain_loss_account_id) {
      checkAccount(
        rows,
        dto.gain_loss_account_id,
        bookId,
        ['revenue', 'expense'],
        'Gain / loss',
      );
    }
  }
}
