import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import { AccountsRepository } from '../accounts/accounts.repository';
import { AccountsService } from '../accounts/accounts.service';
import { BooksService } from '../books/books.service';
import { namesFromTemplate } from '../chart-names.i18n';
import { MappingsRepository } from '../mappings/mappings.repository';
import { MappingsService } from '../mappings/mappings.service';

import type {
  DeliveryAccountIds,
  DeliveryAccountRef,
  DeliveryAccountRow,
  DeliveryBranchAccounts,
} from './delivery-accounts.types';

const APP_SCHEMA = 'app';
const TABLE = 'acc_delivery_accounts';

interface ProviderRef {
  id: string;
  name: string;
}

/*
 * ACC-ENT — the accounts of a delivery company in each branch book:
 *   - collections (receivable) beside 1103003 تحصيلات تطبيقات التوصيل
 *   - commission expense beside 6301001 عمولات تطبيقات التوصيل
 * Created automatically when the company is linked to a branch (or on
 * the first posting); the accountant can point them to other accounts
 * of the same branch book. The mother sees them in every branch tree
 * and in the consolidated view.
 */
@Injectable()
export class DeliveryAccountsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly accountsService: AccountsService,
    private readonly accountsRepository: AccountsRepository,
    private readonly booksService: BooksService,
    private readonly mappingsRepository: MappingsRepository,
    private readonly mappingsService: MappingsService,
  ) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /*
   * Creates the accounts if the branch book is ready; null otherwise
   * (they are created on the first posting).
   */
  async ensureForBranch(
    trx: Knex.Transaction,
    provider: ProviderRef,
    branchId: string,
    actorUserId: string | null,
  ): Promise<DeliveryAccountIds | null> {
    const existing = await this.findRow(provider.id, branchId, trx);

    if (existing) return existing;

    if (!(await this.booksService.findBook(branchId, trx))) return null;

    const [clearing, commission] = await Promise.all([
      this.mappingsRepository.resolveAccountId(
        'delivery_app_clearing',
        branchId,
        trx,
      ),
      this.mappingsRepository.resolveAccountId(
        'delivery_commission',
        branchId,
        trx,
      ),
    ]);

    if (!clearing || !commission) return null;

    return this.create(
      trx,
      provider,
      branchId,
      clearing,
      commission,
      actorUserId,
    );
  }

  /*
   * For the postings (POS / settlements): the accounts of the company
   * in a branch book. A missing mapping → 422 ACCOUNT_MAPPING_MISSING.
   */
  async requireForBranch(
    trx: Knex.Transaction,
    providerId: string,
    branchId: string,
    actorUserId: string | null,
  ): Promise<DeliveryAccountIds> {
    const existing = await this.findRow(providerId, branchId, trx);

    if (existing) return existing;

    const provider = await this.provider(providerId, trx);
    const clearing = await this.mappingsService.resolveAccountId(
      'delivery_app_clearing',
      branchId,
      trx,
    );
    const commission = await this.mappingsService.resolveAccountId(
      'delivery_commission',
      branchId,
      trx,
    );

    return this.create(
      trx,
      provider,
      branchId,
      clearing,
      commission,
      actorUserId,
    );
  }

  /*
   * GET /delivery/providers/:id/accounts
   */
  async listForProvider(providerId: string): Promise<DeliveryBranchAccounts[]> {
    const branches = await this.knex
      .from(`${APP_SCHEMA}.dlv_provider_branches as pb`)
      .join(`${APP_SCHEMA}.branches as b`, 'b.id', 'pb.branch_id')
      .leftJoin(`${APP_SCHEMA}.acc_books as k`, 'k.branch_id', 'pb.branch_id')
      .select<
        { branch_id: string; branch_name: string; book: string | null }[]
      >('pb.branch_id', 'b.name as branch_name', 'k.branch_id as book')
      .where('pb.provider_id', providerId)
      .orderBy('b.name');
    const rows = await this.knex<DeliveryAccountRow>(TABLE)
      .withSchema(APP_SCHEMA)
      .where({ provider_id: providerId });
    const accounts = await this.accountsRepository.findByIds(
      rows.flatMap((row) => [
        row.receivable_account_id,
        row.commission_expense_account_id,
      ]),
    );
    const ref = (id: string | undefined): DeliveryAccountRef | null => {
      const account = accounts.find((item) => item.id === id);

      return account
        ? { account_id: account.id, code: account.code, name: account.name }
        : null;
    };

    return branches.map((branch) => {
      const row = rows.find((item) => item.book_branch_id === branch.branch_id);

      return {
        branch_id: branch.branch_id,
        branch_name: branch.branch_name,
        book_ready: branch.book !== null,
        receivable: ref(row?.receivable_account_id),
        commission_expense: ref(row?.commission_expense_account_id),
      };
    });
  }

  /*
   * PUT /delivery/providers/:id/accounts/:branchId — other accounts of
   * the same branch book (level 4, active; asset / expense).
   */
  async setForBranch(
    providerId: string,
    branchId: string,
    input: {
      receivable_account_id?: string;
      commission_expense_account_id?: string;
    },
    actorUserId: string,
  ): Promise<DeliveryBranchAccounts[]> {
    await this.knex.transaction(async (trx) => {
      const provider = await this.provider(providerId, trx);
      const linked = await trx('dlv_provider_branches')
        .withSchema(APP_SCHEMA)
        .where({ provider_id: providerId, branch_id: branchId })
        .first<{ branch_id: string } | undefined>();

      if (!linked) {
        throw new UnprocessableEntityException({
          code: 'DLV_PROVIDER_BRANCH_NOT_LINKED',
          message: 'The delivery company does not work with this branch.',
        });
      }

      await this.booksService.getBook(branchId, trx);

      const current =
        (await this.findRow(providerId, branchId, trx)) ??
        (await this.requireForBranch(trx, provider.id, branchId, actorUserId));
      const receivable = input.receivable_account_id
        ? await this.assertAccount(
            trx,
            input.receivable_account_id,
            branchId,
            'asset',
            'receivable_account_id',
          )
        : current.receivable_account_id;
      const commission = input.commission_expense_account_id
        ? await this.assertAccount(
            trx,
            input.commission_expense_account_id,
            branchId,
            'expense',
            'commission_expense_account_id',
          )
        : current.commission_expense_account_id;

      await trx(TABLE)
        .withSchema(APP_SCHEMA)
        .where({ provider_id: providerId, book_branch_id: branchId })
        .update({
          receivable_account_id: receivable,
          commission_expense_account_id: commission,
          updated_at: trx.fn.now(),
          updated_by: actorUserId,
        });
    });

    return this.listForProvider(providerId);
  }

  /*
   * The automatic accounts follow the company's name.
   */
  async renameForProvider(
    trx: Knex.Transaction,
    providerId: string,
    oldName: string,
    newName: string,
    actorUserId: string,
  ): Promise<void> {
    const rows = await trx<DeliveryAccountRow>(TABLE)
      .withSchema(APP_SCHEMA)
      .where({ provider_id: providerId });

    for (const row of rows) {
      for (const [id, prefix, template] of [
        [row.receivable_account_id, 'تحصيلات', 'delivery_collections'],
        [row.commission_expense_account_id, 'عمولات', 'delivery_commission'],
      ] as const) {
        await trx('acc_accounts')
          .withSchema(APP_SCHEMA)
          .where({ id, name: `${prefix} ${oldName}` })
          .update({
            name: `${prefix} ${newName}`,
            names: namesFromTemplate(template, newName),
            updated_at: trx.fn.now(),
            updated_by: actorUserId,
          });
      }
    }
  }

  private async create(
    trx: Knex.Transaction,
    provider: ProviderRef,
    branchId: string,
    clearingAccountId: string,
    commissionAccountId: string,
    actorUserId: string | null,
  ): Promise<DeliveryAccountIds> {
    const receivable = await this.accountsService.createSiblingAccount(
      trx,
      clearingAccountId,
      `تحصيلات ${provider.name}`,
      actorUserId,
      namesFromTemplate('delivery_collections', provider.name),
    );
    const commission = await this.accountsService.createSiblingAccount(
      trx,
      commissionAccountId,
      `عمولات ${provider.name}`,
      actorUserId,
      namesFromTemplate('delivery_commission', provider.name),
    );
    const row: DeliveryAccountIds = {
      receivable_account_id: receivable.id,
      commission_expense_account_id: commission.id,
    };

    await trx(TABLE)
      .withSchema(APP_SCHEMA)
      .insert({
        provider_id: provider.id,
        book_branch_id: branchId,
        ...row,
        updated_by: actorUserId,
      });

    return row;
  }

  private async assertAccount(
    trx: Knex.Transaction,
    accountId: string,
    branchId: string,
    type: 'asset' | 'expense',
    field: string,
  ): Promise<string> {
    const account = await this.accountsRepository.findById(accountId, trx);

    if (
      !account ||
      account.book_branch_id !== branchId ||
      account.level !== 4 ||
      !account.is_active ||
      account.account_type !== type
    ) {
      throw new UnprocessableEntityException({
        code: 'DLV_INVALID_ACCOUNT',
        message: `${field} must be an active level-4 ${type} account of this branch's chart.`,
        field,
        expected_type: type,
      });
    }

    return account.id;
  }

  private findRow(
    providerId: string,
    branchId: string,
    trx?: Knex,
  ): Promise<DeliveryAccountIds | undefined> {
    return (trx ?? this.knex)<DeliveryAccountRow>(TABLE)
      .withSchema(APP_SCHEMA)
      .select('receivable_account_id', 'commission_expense_account_id')
      .where({ provider_id: providerId, book_branch_id: branchId })
      .first();
  }

  private async provider(id: string, trx: Knex): Promise<ProviderRef> {
    const row = await trx('dlv_providers')
      .withSchema(APP_SCHEMA)
      .select('id', 'name')
      .where({ id })
      .first<ProviderRef | undefined>();

    if (!row) {
      throw new NotFoundException({
        code: 'DLV_PROVIDER_NOT_FOUND',
        message: 'Delivery company was not found.',
      });
    }

    return row;
  }
}
