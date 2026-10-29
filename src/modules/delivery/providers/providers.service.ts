import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import {
  assertBranchInScope,
  isBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import type { DeleteOutcome } from '../../../common/database/hard-delete';
import { normalizePhone } from '../../../common/validation/phone';

import { fetchRestaurantToday } from '../../inventory/batches/batch-status';

import { DeliveryAccountsService } from '../../accounting/delivery-accounts/delivery-accounts.service';
import type { DeliveryBranchAccounts } from '../../accounting/delivery-accounts/delivery-accounts.types';

import { findBranches } from '../delivery.db';
import {
  dayBefore,
  encryptSecret,
  isUniqueViolation,
  maskSecret,
} from '../delivery.helpers';

import {
  CreateProviderDto,
  ListProvidersQueryDto,
  ProviderBranchAccountsDto,
  ProviderBranchesDto,
  ProviderContactDto,
  ProviderCredentialsDto,
  ProviderTermsDto,
  UpdateProviderDto,
} from './dto/provider.dto';
import { ProvidersRepository } from './providers.repository';
import type {
  ProviderList,
  ProviderRow,
  ProviderTerms,
  ProviderView,
} from './providers.types';

/*
 * FR-DLV-009 — delivery companies: profile, linked branches, dated
 * contract terms and encrypted credentials (never returned).
 */
@Injectable()
export class ProvidersService {
  constructor(
    private readonly repository: ProvidersRepository,
    private readonly deliveryAccounts: DeliveryAccountsService,
  ) {}

  async list(
    query: ListProvidersQueryDto,
    scope: DataScope,
  ): Promise<ProviderList> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const filters = {
      is_active:
        query.is_active === undefined ? undefined : query.is_active === 'true',
      status: query.status ?? 'active',
      branch_id: query.branch_id,
      search: query.search?.trim() || undefined,
      scope,
      limit,
      offset: (page - 1) * limit,
    } as const;
    const [rows, total] = await Promise.all([
      this.repository.list(filters),
      this.repository.count(filters),
    ]);

    return { items: await this.views(rows, scope), total, page, limit };
  }

  async get(id: string, scope: DataScope): Promise<ProviderView> {
    const [view] = await this.views([await this.load(id)], scope);

    if (
      !scope.all_branches &&
      !view.branches.some((branch) => isBranchInScope(scope, branch.branch_id))
    ) {
      throw this.notFound();
    }

    return view;
  }

  async create(
    dto: CreateProviderDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<ProviderView> {
    const id = await this.save(() =>
      this.repository.insert(this.repository.knex, {
        code: dto.code.trim(),
        name: dto.name.trim(),
        provider_type: dto.provider_type,
        integration_mode: dto.integration_mode ?? 'manual',
        tax_number: dto.tax_number?.trim() || null,
        contact: JSON.stringify(this.contact({}, dto.contact)),
        notes: dto.notes?.trim() || null,
        created_by: actorUserId,
      }),
    );

    return this.get(id, scope);
  }

  async update(
    id: string,
    dto: UpdateProviderDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<ProviderView> {
    const provider = await this.load(id);

    this.assertNotArchived(provider);

    const data: Record<string, unknown> = { updated_by: actorUserId };

    if (dto.code !== undefined) data.code = dto.code.trim();
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.provider_type !== undefined) data.provider_type = dto.provider_type;
    if (dto.integration_mode !== undefined)
      data.integration_mode = dto.integration_mode;
    if (dto.tax_number !== undefined)
      data.tax_number = dto.tax_number?.trim() || null;
    if (dto.contact !== undefined)
      data.contact = JSON.stringify(
        this.contact(provider.contact, dto.contact),
      );
    if (dto.notes !== undefined) data.notes = dto.notes?.trim() || null;
    if (dto.is_active !== undefined) data.is_active = dto.is_active;

    await this.save(() =>
      this.repository.knex.transaction(async (trx) => {
        await this.repository.update(trx, id, data);

        /* ACC-ENT: its accounts in the branch charts follow the name */
        if (dto.name !== undefined && dto.name.trim() !== provider.name) {
          await this.deliveryAccounts.renameForProvider(
            trx,
            id,
            provider.name,
            dto.name.trim(),
            actorUserId,
          );
        }

        return id;
      }),
    );

    return this.get(id, scope);
  }

  /*
   * No setup (rules, policies, price lists, mappings) → deleted;
   * otherwise archived. Orders / settlements come with the POS.
   */
  async remove(id: string, actorUserId: string): Promise<DeleteOutcome> {
    const provider = await this.load(id);

    if (provider.archived_at) return { archived: true };

    return this.repository.knex.transaction(async (trx) => {
      if (!(await this.repository.hasSetup(trx, id))) {
        await this.repository.delete(trx, id);

        return { deleted: true as const };
      }

      await this.repository.update(trx, id, {
        archived_at: trx.fn.now(),
        is_active: false,
        updated_by: actorUserId,
      });

      return { archived: true as const };
    });
  }

  async restore(
    id: string,
    scope: DataScope,
    actorUserId: string,
  ): Promise<ProviderView> {
    const provider = await this.load(id);

    if (!provider.archived_at) {
      throw new ConflictException({
        code: 'DLV_PROVIDER_NOT_ARCHIVED',
        message: 'The delivery company is not archived.',
      });
    }

    await this.repository.update(this.repository.knex, id, {
      archived_at: null,
      is_active: true,
      updated_by: actorUserId,
    });

    return this.get(id, scope);
  }

  async setBranches(
    id: string,
    dto: ProviderBranchesDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<ProviderView> {
    const provider = await this.load(id);

    this.assertNotArchived(provider);

    const ids = dto.branches.map((row) => row.branch_id);

    if (new Set(ids).size !== ids.length) {
      throw new UnprocessableEntityException({
        code: 'DUPLICATE_BRANCH',
        message: 'A branch is listed twice.',
      });
    }

    const found = await findBranches(this.repository.knex, ids);
    const missing = ids.filter(
      (branchId) =>
        !found.some((branch) => branch.id === branchId && !branch.archived_at),
    );

    if (missing.length > 0) {
      throw new UnprocessableEntityException({
        code: 'BRANCH_NOT_FOUND',
        message: 'A branch was not found or is archived.',
        branch_ids: missing,
      });
    }

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.replaceBranches(
        trx,
        id,
        dto.branches.map((row) => ({
          branch_id: row.branch_id,
          external_store_id: row.external_store_id?.trim() || null,
          is_active: row.is_active ?? true,
        })),
      );
      await this.repository.update(trx, id, { updated_by: actorUserId });

      /*
       * ACC-ENT — the company's accounts in each branch chart (a branch
       * whose chart is not set up yet gets them on the first posting).
       */
      for (const row of dto.branches) {
        await this.deliveryAccounts.ensureForBranch(
          trx,
          { id: provider.id, name: provider.name },
          row.branch_id,
          actorUserId,
        );
      }
    });

    return this.get(id, scope);
  }

  /*
   * ACC-ENT — GET /delivery/providers/:id/accounts
   */
  async accounts(id: string): Promise<DeliveryBranchAccounts[]> {
    await this.load(id);

    return this.deliveryAccounts.listForProvider(id);
  }

  /*
   * ACC-ENT — PUT /delivery/providers/:id/accounts/:branchId
   */
  async setAccounts(
    id: string,
    branchId: string,
    dto: ProviderBranchAccountsDto,
    actorUserId: string,
  ): Promise<DeliveryBranchAccounts[]> {
    this.assertNotArchived(await this.load(id));

    return this.deliveryAccounts.setForBranch(id, branchId, dto, actorUserId);
  }

  /* ------------------------------ terms ----------------------------- */

  async terms(id: string, scope: DataScope): Promise<ProviderTerms[]> {
    await this.get(id, scope);

    return this.repository.listTerms(this.repository.knex, id);
  }

  /*
   * A new version of the terms from effective_from; the latest one ends
   * the day before. Old orders keep the terms they were made under.
   */
  async addTerms(
    id: string,
    dto: ProviderTermsDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<ProviderTerms[]> {
    this.assertNotArchived(await this.load(id));

    const today = await fetchRestaurantToday(this.repository.knex);
    const from = dto.effective_from?.slice(0, 10) ?? today;

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.lockProvider(trx, id);

      const [latest] = await this.repository.listTerms(trx, id);

      if (latest) {
        if (from < today) {
          throw new UnprocessableEntityException({
            code: 'DLV_TERMS_BACKDATED',
            message: 'New terms cannot start in the past.',
            today,
          });
        }

        if (from <= latest.effective_from) {
          throw new UnprocessableEntityException({
            code: 'DLV_TERMS_DATE_CONFLICT',
            message: 'New terms must start after the latest terms.',
            latest_effective_from: latest.effective_from,
          });
        }

        await this.repository.updateTerms(trx, latest.id, {
          effective_to: dayBefore(from),
        });
      }

      await this.repository.insertTerms(trx, {
        provider_id: id,
        settlement_cycle: dto.settlement_cycle,
        settlement_grace_days: dto.settlement_grace_days ?? 0,
        collection_mode: dto.collection_mode,
        commission_tax_treatment: dto.commission_tax_treatment,
        commission_tax_rate:
          dto.commission_tax_treatment === 'exempt'
            ? '0.0000'
            : new Decimal(dto.commission_tax_rate ?? 0).toFixed(4),
        price_tolerance: new Decimal(dto.price_tolerance ?? 0.01).toFixed(4),
        effective_from: from,
        notes: dto.notes?.trim() || null,
        created_by: actorUserId,
      });
    });

    return this.terms(id, scope);
  }

  /*
   * Only terms that have not started yet; the previous ones become open
   * again.
   */
  async removeTerms(
    id: string,
    termsId: string,
    scope: DataScope,
  ): Promise<ProviderTerms[]> {
    const today = await fetchRestaurantToday(this.repository.knex);

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.lockProvider(trx, id);

      const all = await this.repository.listTerms(trx, id);
      const index = all.findIndex((row) => row.id === termsId);

      if (index === -1) {
        throw new NotFoundException({
          code: 'DLV_TERMS_NOT_FOUND',
          message: 'Contract terms were not found.',
        });
      }

      if (index !== 0 || all[index].effective_from <= today) {
        throw new ConflictException({
          code: 'DLV_TERMS_STARTED',
          message:
            'Only the latest terms that have not started yet can be removed.',
        });
      }

      await this.repository.deleteTerms(trx, termsId);

      if (all[1]) {
        await this.repository.updateTerms(trx, all[1].id, {
          effective_to: null,
        });
      }
    });

    return this.terms(id, scope);
  }

  /* ------------------------------ credentials ----------------------- */

  async setCredentials(
    id: string,
    dto: ProviderCredentialsDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<ProviderView> {
    this.assertNotArchived(await this.load(id));

    const data: Record<string, unknown> = {
      credentials_rotated_at: this.repository.knex.fn.now(),
      credentials_rotated_by: actorUserId,
      updated_by: actorUserId,
    };

    if (dto.api_key !== undefined) {
      const value = dto.api_key?.trim() || null;

      data.api_key_encrypted = value ? encryptSecret(value) : null;
      data.api_key_last4 = value ? value.slice(-4) : null;
    }

    if (dto.webhook_secret !== undefined) {
      const value = dto.webhook_secret?.trim() || null;

      data.webhook_secret_encrypted = value ? encryptSecret(value) : null;
      data.webhook_secret_last4 = value ? value.slice(-4) : null;
    }

    if (dto.api_key === undefined && dto.webhook_secret === undefined) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'Send api_key and / or webhook_secret.',
      });
    }

    await this.repository.update(this.repository.knex, id, data);

    return this.get(id, scope);
  }

  /* ------------------------------ helpers --------------------------- */

  private contact(
    current: ProviderContactDto | Record<string, unknown>,
    sent: ProviderContactDto | undefined,
  ): Record<string, unknown> {
    const result: Record<string, unknown> = { ...current };

    if (!sent) return result;
    if (sent.name !== undefined) result.name = sent.name?.trim() || null;
    if (sent.phone !== undefined)
      result.phone = normalizePhone(sent.phone, 'contact.phone') ?? null;
    if (sent.email !== undefined)
      result.email = sent.email?.trim().toLowerCase() || null;

    return result;
  }

  private async views(
    rows: ProviderRow[],
    scope: DataScope,
  ): Promise<ProviderView[]> {
    const ids = rows.map((row) => row.id);
    const today = await fetchRestaurantToday(this.repository.knex);
    const [branches, terms] = await Promise.all([
      this.repository.branchesOf(ids),
      this.repository.termsOn(ids, today),
    ]);

    return rows.map((row) => {
      const {
        api_key_encrypted: _key,
        webhook_secret_encrypted: _secret,
        api_key_last4: keyLast4,
        webhook_secret_last4: secretLast4,
        ...rest
      } = row;

      void _key;
      void _secret;

      return {
        ...rest,
        credentials: {
          api_key: maskSecret(keyLast4),
          webhook_secret: maskSecret(secretLast4),
          rotated_at: row.credentials_rotated_at,
        },
        branches: branches
          .filter(
            (branch) =>
              branch.provider_id === row.id &&
              isBranchInScope(scope, branch.branch_id),
          )
          .map(({ provider_id: _provider, ...branch }) => {
            void _provider;

            return branch;
          }),
        current_terms: terms.find((t) => t.provider_id === row.id) ?? null,
      };
    });
  }

  private assertNotArchived(provider: ProviderRow): void {
    if (provider.archived_at) {
      throw new ConflictException({
        code: 'DLV_PROVIDER_ARCHIVED',
        message: 'The delivery company is archived.',
      });
    }
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'DLV_PROVIDER_NOT_FOUND',
      message: 'Delivery company was not found.',
    });
  }

  private async load(id: string): Promise<ProviderRow> {
    const provider = await this.repository.findById(this.repository.knex, id);

    if (!provider) throw this.notFound();

    return provider;
  }

  private async save(run: () => Promise<string>): Promise<string> {
    try {
      return await run();
    } catch (error) {
      if (isUniqueViolation(error, 'uq_dlv_providers_code')) {
        throw new ConflictException({
          code: 'DLV_PROVIDER_CODE_DUPLICATE',
          message: 'Another delivery company has this code.',
        });
      }

      throw error;
    }
  }
}
