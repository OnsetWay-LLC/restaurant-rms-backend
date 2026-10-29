import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type {
  ExemptItemsDto,
  TaxAuditQueryDto,
  UpdateBranchTaxConfigDto,
  UpdateChannelGroupDto,
  UpdateTaxSettingsDto,
} from './dto/tax.dto';
import { TaxRepository } from './tax.repository';
import { TAX_CHANNELS } from './tax.types';
import type {
  AuditRow,
  BranchTaxConfig,
  BranchTaxView,
  ChannelGroup,
  SetupIssue,
  TaxSettings,
  TaxSettingsView,
} from './tax.types';

const SETTINGS_FIELDS = [
  'tax_basis',
  'price_includes_tax',
  'service_charge_enabled',
  'service_charge_rate',
  'service_charge_taxable',
  'service_charge_treatment',
  'service_charge_channels',
  'tax_period_months',
  'tax_period_start_date',
] as const;

type SettingsField = (typeof SETTINGS_FIELDS)[number];

const BRANCH_FIELDS = [
  'tax_registration_number',
  'commercial_registration_number',
  'einvoice_system',
  'exemption_approval_threshold',
] as const;

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/*
 * TAX T-1 — head office settings, channel tax, branch registration,
 * setup status and change log.
 */
@Injectable()
export class TaxConfigService {
  constructor(private readonly repository: TaxRepository) {}

  /* ------------------------------ settings ------------------------ */

  async getSettings(): Promise<TaxSettingsView> {
    const settings = await this.repository.getSettings();

    return {
      ...settings,
      service_charge_exempt_items: await this.repository.listExemptItems(),
    };
  }

  async updateSettings(
    dto: UpdateTaxSettingsDto,
    actor: string,
  ): Promise<TaxSettingsView> {
    const sent = SETTINGS_FIELDS.filter(
      (field) => (dto as Record<string, unknown>)[field] !== undefined,
    );

    if (sent.length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one setting is required.',
      });
    }

    await this.repository.knex.transaction(async (trx) => {
      const current = await this.repository.lockSettings(trx);
      const next: TaxSettings = { ...current };

      for (const field of sent) {
        (next as unknown as Record<SettingsField, unknown>)[field] = (
          dto as Record<string, unknown>
        )[field];
      }

      if (dto.service_charge_rate !== undefined) {
        next.service_charge_rate =
          dto.service_charge_rate === null
            ? null
            : new Decimal(dto.service_charge_rate).toFixed(4);
      }

      /*
       * Changing inclusive / exclusive changes what the customer pays.
       */
      if (
        dto.price_includes_tax !== undefined &&
        current.price_includes_tax !== null &&
        dto.price_includes_tax !== current.price_includes_tax &&
        dto.confirm_price_mode_change !== true
      ) {
        throw new ConflictException({
          code: 'PRICE_MODE_CONFIRMATION_REQUIRED',
          message:
            'Changing inclusive / exclusive prices changes what customers pay. Send confirm_price_mode_change = true.',
          current: current.price_includes_tax,
          requested: dto.price_includes_tax,
        });
      }

      this.assertServiceCharge(next);
      this.assertPeriod(next);

      const changed = SETTINGS_FIELDS.filter(
        (field) => !same(current[field], next[field]),
      );

      if (changed.length === 0) return;

      const data: Record<string, unknown> = {};
      const oldValues: Record<string, unknown> = {};

      for (const field of changed) {
        data[field] = next[field];
        oldValues[field] = current[field];
      }

      await this.repository.updateSettings(trx, {
        ...data,
        updated_by: actor,
        updated_at: new Date(),
      });
      await this.repository.audit(trx, {
        entity: 'settings',
        action: 'update',
        old_values: oldValues,
        new_values: data,
        changed_by: actor,
      });
    });

    return this.getSettings();
  }

  async replaceExemptItems(
    dto: ExemptItemsDto,
    actor: string,
  ): Promise<TaxSettingsView> {
    const found = new Set(await this.repository.existingItemIds(dto.item_ids));
    const unknown = dto.item_ids.filter((id) => !found.has(id));

    if (unknown.length > 0) {
      throw new UnprocessableEntityException({
        code: 'MENU_ITEM_NOT_FOUND',
        message: 'Some menu items do not exist.',
        item_ids: unknown,
      });
    }

    const before = await this.repository.listExemptItems();

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.replaceExemptItems(trx, dto.item_ids, actor);
      await this.repository.audit(trx, {
        entity: 'service_charge_exempt_items',
        action: 'replace',
        old_values: before.map((item) => item.item_id),
        new_values: dto.item_ids,
        changed_by: actor,
      });
    });

    return this.getSettings();
  }

  /* ------------------------------ channels ------------------------ */

  async getChannels(): Promise<ChannelGroup[]> {
    const rows = await this.repository.listChannelGroups();
    const byChannel = new Map(rows.map((row) => [row.channel, row]));

    return TAX_CHANNELS.map((channel) => {
      const row = byChannel.get(channel);

      return {
        channel,
        tax_group_id: row?.tax_group_id ?? null,
        tax_group_code: row?.tax_group_code ?? null,
        tax_group_name: row?.tax_group_name ?? null,
        tax_group_active: row?.tax_group_active ?? null,
      };
    });
  }

  async setChannel(
    channel: string,
    dto: UpdateChannelGroupDto,
    actor: string,
  ): Promise<ChannelGroup[]> {
    if (!(TAX_CHANNELS as readonly string[]).includes(channel)) {
      throw new NotFoundException({
        code: 'UNKNOWN_CHANNEL',
        message: `Channel must be one of: ${TAX_CHANNELS.join(', ')}.`,
      });
    }

    await this.repository.knex.transaction(async (trx) => {
      if (dto.tax_group_id !== null) {
        const group = await this.repository.findGroup(dto.tax_group_id, trx);

        if (!group) {
          throw new NotFoundException({
            code: 'TAX_GROUP_NOT_FOUND',
            message: 'Tax group was not found.',
          });
        }

        if (!group.is_active) {
          throw new UnprocessableEntityException({
            code: 'TAX_GROUP_INACTIVE',
            message: 'The tax group is inactive.',
          });
        }
      }

      const before = await this.repository.findChannelGroup(trx, channel);

      if ((before?.tax_group_id ?? null) === dto.tax_group_id) return;

      await this.repository.setChannelGroup(
        trx,
        channel,
        dto.tax_group_id,
        actor,
      );
      await this.repository.audit(trx, {
        entity: 'channel_tax_group',
        entity_id: channel,
        action: dto.tax_group_id === null ? 'clear' : 'set',
        old_values: { tax_group_id: before?.tax_group_id ?? null },
        new_values: { tax_group_id: dto.tax_group_id },
        changed_by: actor,
      });
    });

    return this.getChannels();
  }

  /* ------------------------------ branch registration ------------- */

  listBranches(): Promise<BranchTaxView[]> {
    return this.repository.listBranchesWithConfig();
  }

  async getBranchConfig(branchId: string): Promise<BranchTaxView> {
    const rows = await this.repository.listBranchesWithConfig();
    const row = rows.find((branch) => branch.id === branchId);

    if (!row) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    return row;
  }

  async updateBranchConfig(
    branchId: string,
    dto: UpdateBranchTaxConfigDto,
    actor: string,
  ): Promise<BranchTaxView> {
    const branch = await this.repository.findBranch(branchId);

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    const sent = BRANCH_FIELDS.filter(
      (field) => (dto as Record<string, unknown>)[field] !== undefined,
    );

    if (sent.length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    /*
     * Each branch is its own taxpayer: the numbers can never be cleared
     * and can never be shared with another branch.
     */
    const registrationFields = [
      'tax_registration_number',
      'commercial_registration_number',
    ] as const;

    for (const field of registrationFields) {
      const raw = dto[field];

      if (raw === undefined) continue;

      if (raw === null) {
        throw new UnprocessableEntityException({
          code: 'REGISTRATION_REQUIRED',
          message: `${field} is required and cannot be cleared.`,
        });
      }

      const owner = await this.repository.findRegistrationOwner(
        field,
        raw.trim(),
        branchId,
      );

      if (owner) {
        throw new ConflictException({
          code:
            field === 'tax_registration_number'
              ? 'TAX_REGISTRATION_ALREADY_USED'
              : 'COMMERCIAL_REGISTRATION_ALREADY_USED',
          message: 'Another branch already uses this number.',
          branch_id: owner.branch_id,
        });
      }
    }

    await this.repository.knex.transaction(async (trx) => {
      const current: Partial<BranchTaxConfig> =
        (await this.repository.findBranchConfig(branchId)) ?? {};
      const data: Record<string, unknown> = {};
      const oldValues: Record<string, unknown> = {};

      for (const field of sent) {
        const raw = (dto as Record<string, unknown>)[field];
        const value = typeof raw === 'string' ? raw.trim() : raw;

        if (!same(current[field], value)) {
          data[field] = value;
          oldValues[field] = current[field] ?? null;
        }
      }

      if (Object.keys(data).length === 0) return;

      await this.repository.upsertBranchConfig(trx, branchId, {
        ...data,
        updated_by: actor,
        updated_at: new Date(),
      });
      await this.repository.audit(trx, {
        entity: 'branch_config',
        entity_id: branchId,
        branch_id: branchId,
        action: 'update',
        old_values: oldValues,
        new_values: data,
        changed_by: actor,
      });
    });

    return this.getBranchConfig(branchId);
  }

  /* ------------------------------ setup status -------------------- */

  /*
   * What is still missing before tax can be calculated (T-2 refuses
   * with TAX_CONFIG_MISSING while there are errors).
   */
  async setupStatus(): Promise<{ ready: boolean; issues: SetupIssue[] }> {
    const issues: SetupIssue[] = [];
    const settings = await this.repository.getSettings();
    const groups = await this.repository.listGroups(false);
    const branches = (await this.repository.listBranchesWithConfig()).filter(
      (branch) => branch.status === 'active',
    );

    if (!settings.tax_basis) {
      issues.push({
        severity: 'error',
        code: 'TAX_BASIS_MISSING',
        message: 'Choose the tax basis (by item or by channel).',
      });
    }

    if (settings.price_includes_tax === null) {
      issues.push({
        severity: 'error',
        code: 'PRICE_MODE_MISSING',
        message: 'Choose whether menu prices include tax.',
      });
    }

    if (groups.length === 0) {
      issues.push({
        severity: 'error',
        code: 'NO_TAX_GROUPS',
        message: 'Add at least one tax group.',
      });
    }

    if (settings.tax_basis === 'channel') {
      for (const channel of await this.getChannels()) {
        if (!channel.tax_group_id) {
          issues.push({
            severity: 'warning',
            code: 'CHANNEL_GROUP_MISSING',
            message: `No tax group for channel ${channel.channel}; sales on it will be refused.`,
            channel: channel.channel,
          });
        } else if (!channel.tax_group_active) {
          issues.push({
            severity: 'error',
            code: 'CHANNEL_GROUP_INACTIVE',
            message: `The tax group of channel ${channel.channel} is inactive.`,
            channel: channel.channel,
          });
        }
      }
    }

    const headOffice = await this.repository.findHeadOffice();
    const today = await this.repository.todayIn(
      headOffice?.timezone_code ?? 'UTC',
    );
    const countries = [
      ...new Set(branches.map((branch) => branch.country_code)),
    ];

    for (const missing of await this.repository.missingRates(
      countries,
      today,
    )) {
      issues.push({
        severity: 'error',
        code: 'RATE_MISSING',
        message: `No rate today for group ${missing.tax_group_code} in ${missing.country_code}.`,
        country_code: missing.country_code,
        tax_group_code: missing.tax_group_code,
      });
    }

    for (const branch of branches) {
      if (!branch.tax_registration_number) {
        issues.push({
          severity: 'error',
          code: 'TAX_REGISTRATION_MISSING',
          message: `Branch ${branch.name} has no tax registration number.`,
          branch_id: branch.id,
        });
      }
    }

    await this.menuIssues(issues, settings.tax_basis, groups);

    if (!settings.tax_period_months) {
      issues.push({
        severity: 'warning',
        code: 'TAX_PERIOD_MISSING',
        message: 'Choose the tax period (needed for tax returns).',
      });
    }

    return {
      ready: !issues.some((issue) => issue.severity === 'error'),
      issues,
    };
  }

  /*
   * Menu codes that are not an active tax group, and (basis item)
   * active items without a group on the item, a channel or a category.
   */
  private async menuIssues(
    issues: SetupIssue[],
    basis: TaxSettings['tax_basis'],
    groups: { code: string }[],
  ): Promise<void> {
    const active = new Set(groups.map((group) => group.code));
    const menu = await this.repository.menuTaxCodes();
    const used = [
      ...menu.categories.map((row) => row.tax_group_code),
      ...menu.items.map((row) => row.default_tax_group_code),
      ...menu.channels.map((row) => row.tax_group_code),
      ...menu.combos.map((row) => row.tax_group_code),
    ].filter((code): code is string => code !== null);
    const unknown = [...new Set(used.filter((code) => !active.has(code)))];

    if (unknown.length > 0) {
      issues.push({
        severity: 'warning',
        code: 'MENU_TAX_GROUP_UNKNOWN',
        message:
          'The menu uses tax group codes that do not exist or are inactive.',
        codes: unknown,
      });
    }

    if (basis !== 'item') return;

    const categories = new Map(menu.categories.map((row) => [row.id, row]));
    const withChannel = new Set(menu.channels.map((row) => row.item_id));
    const fromCategory = (id: string): string | null => {
      let current = categories.get(id);

      for (let depth = 0; current && depth < 10; depth += 1) {
        if (current.tax_group_code) return current.tax_group_code;
        current = current.parent_category_id
          ? categories.get(current.parent_category_id)
          : undefined;
      }

      return null;
    };
    const missing = menu.items.filter(
      (item) =>
        !item.default_tax_group_code &&
        !withChannel.has(item.id) &&
        !fromCategory(item.category_id),
    ).length;

    if (missing > 0) {
      issues.push({
        severity: 'warning',
        code: 'MENU_ITEM_WITHOUT_TAX_GROUP',
        message: `${missing} active menu item(s) have no tax group on the item or its category.`,
        count: missing,
      });
    }
  }

  /* ------------------------------ change log ---------------------- */

  async audit(query: TaxAuditQueryDto): Promise<{
    items: AuditRow[];
    total: number;
    page: number;
    limit: number;
  }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const result = await this.repository.listAudit({
      entity: query.entity,
      branch_id: query.branch_id,
      page,
      limit,
    });

    return { ...result, page, limit };
  }

  /* ------------------------------ helpers ------------------------- */

  private assertServiceCharge(next: TaxSettings): void {
    if (!next.service_charge_enabled) return;

    if (next.service_charge_taxable === null) {
      throw new UnprocessableEntityException({
        code: 'SERVICE_CHARGE_TAXABLE_UNDEFINED',
        message:
          'Choose whether sales tax is calculated on the service charge (service_charge_taxable).',
      });
    }

    const missing: string[] = [];

    if (next.service_charge_rate === null) missing.push('service_charge_rate');
    if (next.service_charge_treatment === null)
      missing.push('service_charge_treatment');
    if (next.service_charge_channels.length === 0)
      missing.push('service_charge_channels');

    if (missing.length > 0) {
      throw new UnprocessableEntityException({
        code: 'SERVICE_CHARGE_INCOMPLETE',
        message:
          'The service charge needs these settings before it is enabled.',
        missing,
      });
    }
  }

  private assertPeriod(next: TaxSettings): void {
    if (
      (next.tax_period_months === null) !==
      (next.tax_period_start_date === null)
    ) {
      throw new UnprocessableEntityException({
        code: 'TAX_PERIOD_INCOMPLETE',
        message: 'tax_period_months and tax_period_start_date go together.',
      });
    }
  }
}
