import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { Knex } from 'knex';

import {
  CODE_PREFIX_BY_TYPE,
  MAPPING_KEYS,
  MAX_ACCOUNT_LEVEL,
  NORMAL_BALANCE_BY_TYPE,
} from '../accounting.constants';
import {
  ROOT_ACCOUNTS,
  TEMPLATE_ACCOUNTS,
  TEMPLATE_MAPPINGS,
} from '../default-chart';
import type { DefaultAccount } from '../default-chart';

import type { CreateAccountDto } from './dto/create-account.dto';
import type { InitializeChartDto } from './dto/initialize-chart.dto';
import type { ListAccountsQueryDto } from './dto/list-accounts-query.dto';
import type { UpdateAccountDto } from './dto/update-account.dto';

import { AccountsRepository } from './accounts.repository';

import type {
  Account,
  AccountTreeNode,
  ChartStatus,
  UpdateAccountRecord,
} from './accounts.types';

function hasPostgresCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

@Injectable()
export class AccountsService {
  constructor(private readonly accountsRepository: AccountsRepository) {}

  /*
   * GET /accounting/accounts — flat list (by code) or tree.
   */
  async getAccounts(
    query: ListAccountsQueryDto,
  ): Promise<Account[] | AccountTreeNode[]> {
    const accounts = await this.accountsRepository.findAll({
      search: query.search?.trim() || undefined,
      account_type: query.account_type,
      is_active: query.is_active,
      is_postable: query.is_postable,
    });

    if (!query.tree) {
      return accounts;
    }

    return this.buildTree(accounts);
  }

  /*
   * GET /accounting/accounts/status — has the owner set up the chart?
   */
  async getChartStatus(): Promise<ChartStatus> {
    const [count, mapped] = await Promise.all([
      this.accountsRepository.countAll(),
      this.accountsRepository.findMappedKeys(),
    ]);

    return {
      initialized: count > 0,
      accounts_count: count,
      unmapped_keys: MAPPING_KEYS.filter((key) => !mapped.includes(key)),
    };
  }

  /*
   * POST /accounting/accounts/initialize — one time only.
   * Project decision (team lead): the owner chooses the ready template
   * or builds the chart; either way it stays editable.
   */
  async initializeChart(
    dto: InitializeChartDto,
    actorUserId: string,
  ): Promise<ChartStatus> {
    await this.accountsRepository.transaction(async (trx) => {
      await this.accountsRepository.lockChart(trx);

      if ((await this.accountsRepository.countAll(trx)) > 0) {
        throw new ConflictException({
          code: 'CHART_ALREADY_INITIALIZED',
          message: 'The chart of accounts is already set up.',
        });
      }

      const accounts =
        dto.mode === 'template'
          ? [...ROOT_ACCOUNTS, ...TEMPLATE_ACCOUNTS]
          : ROOT_ACCOUNTS;

      const parentCodes = new Set(
        accounts
          .map((account) => account.parent)
          .filter((code): code is string => code !== null),
      );

      const idByCode = new Map<string, Account>();

      for (const account of accounts) {
        const created = await this.insertTemplateAccount(
          trx,
          account,
          idByCode,
          parentCodes,
          actorUserId,
        );

        idByCode.set(account.code, created);
      }

      if (dto.mode === 'template') {
        for (const key of MAPPING_KEYS) {
          const account = idByCode.get(TEMPLATE_MAPPINGS[key]);

          if (account) {
            await this.accountsRepository.insertMapping(
              trx,
              key,
              account.id,
              actorUserId,
            );
          }
        }
      }
    });

    return this.getChartStatus();
  }

  private insertTemplateAccount(
    trx: Knex.Transaction,
    account: DefaultAccount,
    idByCode: Map<string, Account>,
    parentCodes: Set<string>,
    actorUserId: string,
  ): Promise<Account> {
    const parent = account.parent ? idByCode.get(account.parent) : undefined;

    return this.accountsRepository.insert(trx, {
      code: account.code,
      name: account.name,
      account_type: account.type,
      normal_balance: NORMAL_BALANCE_BY_TYPE[account.type],
      parent_account_id: parent?.id ?? null,
      level: parent ? parent.level + 1 : 1,
      is_postable: !parentCodes.has(account.code),
      is_system: parent === undefined,
      is_active: true,
      created_by: actorUserId,
    });
  }

  async getAccount(id: string): Promise<Account> {
    const account = await this.accountsRepository.findById(id);

    if (!account) {
      throw this.accountNotFound();
    }

    return account;
  }

  /*
   * FR-ACC-002 — GET /accounting/accounts/next-code
   */
  async getNextCode(parentAccountId: string): Promise<{ code: string }> {
    const parent = await this.getAccount(parentAccountId);

    this.assertCanHaveChild(parent);

    const children =
      await this.accountsRepository.findChildCodes(parentAccountId);

    return {
      code: this.nextChildCode(
        parent,
        children.map((c) => c.code),
      ),
    };
  }

  /*
   * FR-ACC-001 / 002 — POST /accounting/accounts
   */
  async createAccount(
    dto: CreateAccountDto,
    actorUserId: string,
  ): Promise<Account> {
    try {
      return await this.accountsRepository.transaction((trx) =>
        this.createInTransaction(trx, dto, actorUserId),
      );
    } catch (error) {
      if (hasPostgresCode(error, '23505')) {
        throw this.duplicateCode();
      }

      throw error;
    }
  }

  /*
   * PATCH /accounting/accounts/:id — rename / (de)activate.
   */
  async updateAccount(
    id: string,
    dto: UpdateAccountDto,
    actorUserId: string,
  ): Promise<Account> {
    const account = await this.getAccount(id);
    const changes: UpdateAccountRecord = {};

    if (dto.name !== undefined && dto.name.trim() !== account.name) {
      changes.name = dto.name.trim();
    }

    if (dto.is_active !== undefined && dto.is_active !== account.is_active) {
      if (dto.is_active) {
        await this.assertParentActive(account);
      } else {
        await this.assertCanDeactivate(account);
      }

      changes.is_active = dto.is_active;
    }

    if (Object.keys(changes).length === 0) {
      throw new BadRequestException({
        code: 'NOTHING_TO_UPDATE',
        message: 'No changes were provided.',
      });
    }

    const updated = await this.accountsRepository.update(
      id,
      changes,
      actorUserId,
    );

    if (!updated) {
      throw this.accountNotFound();
    }

    return updated;
  }

  /*
   * Used inside another module's transaction (e.g. the supplier's own
   * payable account). Same rules as POST /accounting/accounts.
   */
  createChildAccount(
    trx: Knex.Transaction,
    parentAccountId: string,
    name: string,
    actorUserId: string,
  ): Promise<Account> {
    return this.createInTransaction(
      trx,
      { parent_account_id: parentAccountId, name },
      actorUserId,
    );
  }

  private async createInTransaction(
    trx: Knex.Transaction,
    dto: CreateAccountDto,
    actorUserId: string,
  ): Promise<Account> {
    const parent = await this.accountsRepository.lockById(
      trx,
      dto.parent_account_id,
    );

    if (!parent) {
      throw new NotFoundException({
        code: 'PARENT_ACCOUNT_NOT_FOUND',
        message: 'Parent account was not found.',
      });
    }

    this.assertCanHaveChild(parent);

    /*
     * BR-ACC-02 — an account that already has journal lines stays a
     * leaf (its history would end up on a header account).
     */
    if (
      parent.is_postable &&
      (await this.accountsRepository.countJournalLines(parent.id, trx)) > 0
    ) {
      throw new ConflictException({
        code: 'PARENT_ACCOUNT_HAS_ENTRIES',
        message:
          'This account already has journal entries and cannot get child accounts.',
      });
    }

    /*
     * BR-ACC-01 — the type (and normal balance) come from the parent.
     */
    if (dto.account_type && dto.account_type !== parent.account_type) {
      throw new UnprocessableEntityException({
        code: 'ACCOUNT_TYPE_MISMATCH',
        message: 'An account must have the same type as its parent.',
        parent_account_type: parent.account_type,
      });
    }

    let code: string;

    if (dto.code !== undefined) {
      code = dto.code;

      /*
       * FR-ACC-002 — a manual code must stay inside the type range.
       */
      if (!code.startsWith(CODE_PREFIX_BY_TYPE[parent.account_type])) {
        throw new UnprocessableEntityException({
          code: 'ACCOUNT_CODE_OUT_OF_RANGE',
          message: `Codes of ${parent.account_type} accounts must start with ${CODE_PREFIX_BY_TYPE[parent.account_type]}.`,
        });
      }

      if (await this.accountsRepository.findByCode(code, trx)) {
        throw this.duplicateCode();
      }
    } else {
      const children = await this.accountsRepository.findChildCodes(
        parent.id,
        trx,
      );

      code = this.nextChildCode(
        parent,
        children.map((child) => child.code),
      );
    }

    /*
     * The parent becomes a header account.
     */
    if (parent.is_postable) {
      await this.accountsRepository.markNotPostable(
        trx,
        parent.id,
        actorUserId,
      );
    }

    return this.accountsRepository.insert(trx, {
      code,
      name: dto.name.trim(),
      account_type: parent.account_type,
      normal_balance: NORMAL_BALANCE_BY_TYPE[parent.account_type],
      parent_account_id: parent.id,
      level: parent.level + 1,
      is_postable: true,
      is_system: false,
      is_active: true,
      created_by: actorUserId,
    });
  }

  private assertCanHaveChild(parent: Account): void {
    if (!parent.is_active) {
      throw new UnprocessableEntityException({
        code: 'PARENT_ACCOUNT_INACTIVE',
        message: 'Parent account is inactive.',
      });
    }

    if (parent.level >= MAX_ACCOUNT_LEVEL) {
      throw new UnprocessableEntityException({
        code: 'MAX_ACCOUNT_LEVEL_EXCEEDED',
        message: `The chart of accounts allows at most ${MAX_ACCOUNT_LEVEL} levels.`,
      });
    }
  }

  /*
   * FR-ACC-002 — child code = parent code + suffix.
   * Level 2: 1 digit (1 → 11..19). Level 3+: 2 digits (11 → 1101..1199).
   */
  private nextChildCode(parent: Account, childCodes: string[]): string {
    const suffixLength = parent.level === 1 ? 1 : 2;
    const max = 10 ** suffixLength - 1;

    const used = childCodes
      .filter(
        (code) =>
          code.startsWith(parent.code) &&
          code.length === parent.code.length + suffixLength,
      )
      .map((code) => Number(code.slice(parent.code.length)))
      .filter((value) => Number.isInteger(value));

    const next = used.length === 0 ? 1 : Math.max(...used) + 1;

    if (next > max) {
      throw new ConflictException({
        code: 'ACCOUNT_CODE_RANGE_EXHAUSTED',
        message:
          'No free code is left under this parent. Enter a code manually.',
      });
    }

    return `${parent.code}${String(next).padStart(suffixLength, '0')}`;
  }

  private async assertCanDeactivate(account: Account): Promise<void> {
    if (account.is_system) {
      throw new ConflictException({
        code: 'SYSTEM_ACCOUNT_LOCKED',
        message: 'Root accounts cannot be deactivated.',
      });
    }

    /*
     * FR-ACC-003 — a mapped account cannot be removed.
     */
    if ((await this.accountsRepository.countMappings(account.id)) > 0) {
      throw new ConflictException({
        code: 'ACCOUNT_IS_MAPPED',
        message:
          'Account is used by an account mapping. Change the mapping first.',
      });
    }

    if ((await this.accountsRepository.countActiveChildren(account.id)) > 0) {
      throw new ConflictException({
        code: 'ACCOUNT_HAS_ACTIVE_CHILDREN',
        message: 'Deactivate the child accounts first.',
      });
    }
  }

  private async assertParentActive(account: Account): Promise<void> {
    if (!account.parent_account_id) {
      return;
    }

    const parent = await this.accountsRepository.findById(
      account.parent_account_id,
    );

    if (parent && !parent.is_active) {
      throw new UnprocessableEntityException({
        code: 'PARENT_ACCOUNT_INACTIVE',
        message: 'Activate the parent account first.',
      });
    }
  }

  private buildTree(accounts: Account[]): AccountTreeNode[] {
    const nodes = new Map<string, AccountTreeNode>();

    for (const account of accounts) {
      nodes.set(account.id, { ...account, children: [] });
    }

    const roots: AccountTreeNode[] = [];

    for (const node of nodes.values()) {
      const parent = node.parent_account_id
        ? nodes.get(node.parent_account_id)
        : undefined;

      if (parent) {
        parent.children.push(node);
      } else {
        roots.push(node);
      }
    }

    return roots;
  }

  private accountNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'ACCOUNT_NOT_FOUND',
      message: 'Account was not found.',
    });
  }

  private duplicateCode(): ConflictException {
    return new ConflictException({
      code: 'ACCOUNT_CODE_DUPLICATE',
      message: 'An account with this code already exists.',
    });
  }
}
