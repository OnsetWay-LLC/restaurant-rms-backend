import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import type { AccBook } from '../books/books.types';
import { nextChildCode } from '../books/chart-codes';
import type { CodeRange } from '../books/chart-codes';
import { normalizeNames } from '../chart-names.i18n';
import type { AccountNames } from '../chart-names.i18n';
import { FiscalService } from '../fiscal/fiscal.service';

import type { CreateAccountDto } from './dto/create-account.dto';
import type { ListAccountsQueryDto } from './dto/list-accounts-query.dto';
import type { UpdateAccountDto } from './dto/update-account.dto';

import { AccountsRepository } from './accounts.repository';

import type {
  Account,
  AccountTreeNode,
  BookTree,
  CreateAccountRecord,
  UpdateAccountRecord,
} from './accounts.types';

const VIEW = 'acc.chart-of-accounts.view';
const MANAGE = 'acc.chart-of-accounts.configure';
const DEACTIVATE = 'acc.chart-of-accounts.deactivate';

/*
 * FR-ACC-001 / 002 + ACC-ENT — the chart of every entity.
 * Mode rules (ERP design 2026-10-22):
 * - auto: nothing can be added or changed.
 * - semi: accounts can be added (next free number) and renamed;
 *   system accounts keep their type and nature.
 * - scratch: the user builds the level-4 accounts under the fixed
 *   types; a linked copy cannot change the mother's accounts and adds
 *   its own in the 500–998 range.
 */
@Injectable()
export class AccountsService {
  constructor(
    private readonly accountsRepository: AccountsRepository,
    private readonly booksService: BooksService,
    private readonly access: BookAccessService,
    private readonly fiscalService: FiscalService,
  ) {}

  /*
   * GET /accounting/accounts
   */
  async getAccounts(
    query: ListAccountsQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<Account[] | AccountTreeNode[] | BookTree[]> {
    const visible = (await this.booksService.listAll()).filter(
      (book) =>
        book.initialized &&
        this.access.canRead(user, VIEW, book.branch_id, book.is_mother),
    );

    if (query.book_branch_id) {
      await this.access.assertRead(user, VIEW, query.book_branch_id);
    }

    const bookIds = query.book_branch_id
      ? [query.book_branch_id]
      : visible.map((book) => book.branch_id);

    const filtered = Boolean(
      query.search ||
      query.account_type ||
      query.is_active !== undefined ||
      query.is_postable !== undefined ||
      query.level !== undefined,
    );

    const accounts = await this.accountsRepository.findAll({
      book_branch_ids: bookIds,
      search: query.search?.trim() || undefined,
      account_type: query.account_type,
      is_active: query.is_active,
      is_postable: query.is_postable,
      level: query.level,
    });

    if (!query.tree) return accounts;

    /* a filtered tree would lose its parents: whole books only */
    const all = filtered
      ? await this.accountsRepository.findAll({ book_branch_ids: bookIds })
      : accounts;
    const balances = query.with_balances
      ? await this.balancesOf(bookIds)
      : undefined;

    if (query.book_branch_id) {
      return this.buildTree(all, balances);
    }

    return visible.map((book) => ({
      branch_id: book.branch_id,
      branch_name: book.branch_name,
      is_mother: book.is_mother,
      mode: book.mode as string,
      linked_to_mother: book.linked_to_mother,
      accounts: this.buildTree(
        all.filter((account) => account.book_branch_id === book.branch_id),
        balances,
      ),
    }));
  }

  async getAccount(
    id: string,
    user?: AuthenticatedUserContext,
  ): Promise<Account> {
    const account = await this.accountsRepository.findById(id);

    if (!account) {
      throw this.accountNotFound();
    }

    if (user) await this.access.assertRead(user, VIEW, account.book_branch_id);

    return account;
  }

  /*
   * GET /accounting/accounts/next-code?parent_account_id=
   */
  async getNextCode(
    parentAccountId: string,
    user: AuthenticatedUserContext,
  ): Promise<{ code: string }> {
    const parent = await this.getAccount(parentAccountId);
    const book = await this.writableBook(user, parent.book_branch_id);

    this.assertCanAdd(book, parent);

    const children =
      await this.accountsRepository.findChildCodes(parentAccountId);

    return {
      code: nextChildCode(
        parent.code,
        4,
        children.map((child) => child.code),
        await this.rangeOf(book),
      ),
    };
  }

  /*
   * POST /accounting/accounts
   */
  async createAccount(
    dto: CreateAccountDto,
    user: AuthenticatedUserContext,
  ): Promise<Account> {
    const parent = await this.getAccount(dto.parent_account_id);
    const book = await this.writableBook(user, parent.book_branch_id);

    return this.accountsRepository.transaction((trx) =>
      this.createInTransaction(trx, book, dto, user.claims.sub),
    );
  }

  /*
   * PATCH /accounting/accounts/:id
   */
  async updateAccount(
    id: string,
    dto: UpdateAccountDto,
    user: AuthenticatedUserContext,
  ): Promise<Account> {
    const account = await this.getAccount(id);
    const book = await this.booksService.getBook(account.book_branch_id);
    const motherId = await this.booksService.motherBranchIdOrNull();
    const changes: UpdateAccountRecord = {};
    const actorUserId = user.claims.sub;

    if (dto.name !== undefined && dto.name.trim() !== account.name) {
      this.access.assertWrite(user, MANAGE, book.branch_id, motherId);
      this.assertEditable(book, account);
      changes.name = dto.name.trim();
    }

    /*
     * The translations follow the name: a rename without new translations
     * clears the old ones (they describe the old name); the screen then
     * falls back to `name`.
     */
    if (dto.names !== undefined) {
      this.access.assertWrite(user, MANAGE, book.branch_id, motherId);
      this.assertEditable(book, account);
      changes.names = normalizeNames(dto.names);
    } else if (changes.name !== undefined) {
      changes.names = {};
    }

    if (dto.is_active !== undefined && dto.is_active !== account.is_active) {
      if (!this.access.isRestaurantWide(user, DEACTIVATE)) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'Only the CFO can deactivate accounts.',
          required_permission: DEACTIVATE,
        });
      }

      this.assertEditable(book, account);

      if (dto.is_active) {
        await this.assertParentActive(account);
      } else {
        await this.assertCanDeactivate(account);
      }

      changes.is_active = dto.is_active;
    }

    if (
      dto.mother_account_code !== undefined &&
      dto.mother_account_code !== account.mother_account_code
    ) {
      await this.assertMotherLink(user, book, account, dto.mother_account_code);
      changes.mother_account_code = dto.mother_account_code;
    }

    if (
      dto.cash_flow_class !== undefined &&
      dto.cash_flow_class !== account.cash_flow_class
    ) {
      /* reporting metadata: allowed on system / inherited accounts too */
      this.access.assertWrite(user, MANAGE, book.branch_id, motherId);

      if (
        dto.cash_flow_class !== null &&
        account.statement === 'income_statement'
      ) {
        throw new UnprocessableEntityException({
          code: 'CASH_FLOW_CLASS_NOT_APPLICABLE',
          message: 'Profit and loss accounts are not classified here.',
        });
      }

      changes.cash_flow_class = dto.cash_flow_class;
    }

    if (Object.keys(changes).length === 0) {
      throw new BadRequestException({
        code: 'NOTHING_TO_UPDATE',
        message: 'No changes were provided.',
      });
    }

    return this.accountsRepository.transaction(async (trx) => {
      const updated = await this.accountsRepository.update(
        id,
        changes,
        actorUserId,
        trx,
      );

      if (!updated) {
        throw this.accountNotFound();
      }

      /* linked copies follow the mother (name / active) */
      if (
        book.is_mother &&
        (changes.name || changes.names || changes.is_active !== undefined)
      ) {
        const shared: UpdateAccountRecord = {};

        if (changes.name) shared.name = changes.name;
        if (changes.names) shared.names = changes.names;
        if (changes.is_active !== undefined)
          shared.is_active = changes.is_active;

        await this.accountsRepository.updateCopies(
          trx,
          await this.booksService.linkedBookIds(trx),
          account.code,
          shared,
          actorUserId,
        );
      }

      return updated;
    });
  }

  /*
   * DELETE /accounting/accounts/:id — semi / scratch charts only.
   * Level-4 accounts that are not system accounts and were never used
   * (no journal line, no mapping, no supplier / delivery company).
   * Deleting a mother account deletes its linked copies too.
   */
  async deleteAccount(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    const account = await this.getAccount(id);
    const book = await this.writableBook(user, account.book_branch_id);

    this.assertEditable(book, account);

    if (account.level !== 4 || account.is_system) {
      throw new ConflictException({
        code: 'SYSTEM_ACCOUNT_LOCKED',
        message: 'Types (levels 1–3) and system accounts cannot be deleted.',
      });
    }

    await this.accountsRepository.transaction(async (trx) => {
      const ids = [account.id];

      if (book.is_mother) {
        for (const linkedId of await this.booksService.linkedBookIds(trx)) {
          const copy = await this.accountsRepository.findByCode(
            linkedId,
            account.code,
            trx,
          );

          if (copy?.from_mother) ids.push(copy.id);
        }
      }

      for (const accountId of ids) {
        if (
          (await this.accountsRepository.countJournalLines(accountId, trx)) > 0
        ) {
          throw new ConflictException({
            code: 'ACCOUNT_HAS_ENTRIES',
            message:
              'This account has journal entries: it cannot be deleted, only deactivated (CFO).',
          });
        }
      }

      if ((await this.accountsRepository.countMappings(account.id)) > 0) {
        throw new ConflictException({
          code: 'ACCOUNT_IS_MAPPED',
          message:
            'Account is used by an account mapping. Change the mapping first.',
        });
      }

      if (!(await this.accountsRepository.tryDelete(trx, ids))) {
        throw new ConflictException({
          code: 'ACCOUNT_IN_USE',
          message:
            'This account is used (supplier, delivery company, advance…): deactivate it instead.',
        });
      }
    });
  }

  /*
   * Used inside another module's transaction (the supplier's payable
   * account): a level-4 account beside `siblingAccountId`.
   */
  async createSiblingAccount(
    trx: Knex.Transaction,
    siblingAccountId: string,
    name: string,
    actorUserId: string | null,
    names: AccountNames = {},
  ): Promise<Account> {
    const sibling = await this.accountsRepository.findById(
      siblingAccountId,
      trx,
    );

    if (!sibling?.parent_account_id) {
      throw this.accountNotFound();
    }

    const parent = await this.accountsRepository.lockById(
      trx,
      sibling.parent_account_id,
    );
    const book = await this.booksService.getBook(sibling.book_branch_id, trx);

    if (!parent) throw this.accountNotFound();

    return this.insertChild(trx, book, parent, name, actorUserId, {
      system: true,
      names,
    });
  }

  private async createInTransaction(
    trx: Knex.Transaction,
    book: AccBook,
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

    this.assertCanAdd(book, parent);

    if (
      parent.account_type === 'other' &&
      (!dto.normal_balance || !dto.statement)
    ) {
      throw new UnprocessableEntityException({
        code: 'ACC_OTHER_NATURE_REQUIRED',
        message:
          'An account under «أخرى» needs its nature (debit / credit) and statement (balance sheet / income).',
      });
    }

    const account = await this.insertChild(
      trx,
      book,
      parent,
      dto.name.trim(),
      actorUserId,
      {
        normal:
          parent.account_type === 'other' ? dto.normal_balance : undefined,
        statement: parent.account_type === 'other' ? dto.statement : undefined,
        names: normalizeNames(dto.names),
      },
    );

    /* a linked copy receives the mother's new account */
    if (book.is_mother) {
      for (const linkedId of await this.booksService.linkedBookIds(trx)) {
        const copyParent = await this.accountsRepository.findByCode(
          linkedId,
          parent.code,
          trx,
        );

        if (!copyParent) continue;

        await this.accountsRepository.insert(trx, {
          ...this.recordOf(account),
          book_branch_id: linkedId,
          parent_account_id: copyParent.id,
          from_mother: true,
          created_by: actorUserId,
        });
      }
    }

    return account;
  }

  private async insertChild(
    trx: Knex.Transaction,
    book: AccBook,
    parent: Account,
    name: string,
    actorUserId: string | null,
    options: {
      normal?: Account['normal_balance'];
      statement?: Account['statement'];
      system?: boolean;
      names?: AccountNames;
    } = {},
  ): Promise<Account> {
    const children = await this.accountsRepository.findChildCodes(
      parent.id,
      trx,
    );

    return this.accountsRepository.insert(trx, {
      book_branch_id: book.branch_id,
      code: nextChildCode(
        parent.code,
        4,
        children.map((child) => child.code),
        await this.rangeOf(book, trx),
      ),
      name,
      names: options.names ?? {},
      account_type: parent.account_type,
      normal_balance: options.normal ?? parent.normal_balance,
      statement: options.statement ?? parent.statement,
      parent_account_id: parent.id,
      level: 4,
      is_postable: true,
      is_system: options.system ?? false,
      type_code: parent.type_code,
      is_other: false,
      is_active: true,
      created_by: actorUserId,
    });
  }

  private recordOf(
    account: Account,
  ): Omit<
    CreateAccountRecord,
    'book_branch_id' | 'parent_account_id' | 'created_by'
  > {
    return {
      code: account.code,
      name: account.name,
      names: account.names,
      account_type: account.account_type,
      normal_balance: account.normal_balance,
      statement: account.statement,
      level: account.level,
      is_postable: account.is_postable,
      is_system: account.is_system,
      system_key: account.system_key,
      type_code: account.type_code,
      is_other: account.is_other,
      is_active: account.is_active,
    };
  }

  private async rangeOf(
    book: AccBook,
    trx?: Knex.Transaction,
  ): Promise<CodeRange> {
    if (book.linked_to_mother) return 'branch';

    if (
      book.is_mother &&
      (await this.booksService.linkedBookIds(trx)).length > 0
    ) {
      return 'mother';
    }

    return 'all';
  }

  private async writableBook(
    user: AuthenticatedUserContext,
    branchId: string,
  ): Promise<AccBook> {
    const book = await this.booksService.getBook(branchId);

    this.access.assertWrite(
      user,
      MANAGE,
      branchId,
      await this.booksService.motherBranchIdOrNull(),
    );

    return book;
  }

  private assertCanAdd(book: AccBook, parent: Account): void {
    if (book.mode === 'auto') throw this.bookLocked();

    if (parent.level !== 3) {
      throw new UnprocessableEntityException({
        code: 'ACC_PARENT_NOT_CATEGORY',
        message: 'Accounts are added under a level-3 category.',
        parent_level: parent.level,
      });
    }

    if (!parent.is_active) {
      throw new UnprocessableEntityException({
        code: 'PARENT_ACCOUNT_INACTIVE',
        message: 'Parent account is inactive.',
      });
    }
  }

  private assertEditable(book: AccBook, account: Account): void {
    if (book.mode === 'auto') throw this.bookLocked();

    if (account.from_mother && book.linked_to_mother) {
      throw new ConflictException({
        code: 'ACC_ACCOUNT_FROM_MOTHER',
        message:
          "This account comes from the mother's chart; it changes in the mother only.",
      });
    }
  }

  /*
   * Scratch branch (not a copy): the precise mother account of a
   * level-4 account, inside the same level-3 type.
   */
  private async assertMotherLink(
    user: AuthenticatedUserContext,
    book: AccBook,
    account: Account,
    code: string | null,
  ): Promise<void> {
    const motherId = await this.booksService.motherBranchId();

    this.access.assertWrite(user, MANAGE, motherId, motherId);

    if (book.is_mother || book.mode !== 'scratch' || book.linked_to_mother) {
      throw new UnprocessableEntityException({
        code: 'ACC_MOTHER_LINK_NOT_NEEDED',
        message:
          'Only the accounts of a branch built from scratch are linked to a mother account; the others match by number.',
      });
    }

    if (account.level !== 4) {
      throw new UnprocessableEntityException({
        code: 'ACCOUNT_NOT_POSTABLE',
        message: 'Only level-4 accounts are linked.',
      });
    }

    if (code === null) return;

    const target = await this.accountsRepository.findByCode(motherId, code);

    if (
      !target ||
      target.level !== 4 ||
      target.type_code !== account.type_code
    ) {
      throw new UnprocessableEntityException({
        code: 'ACC_MOTHER_ACCOUNT_INVALID',
        message: 'Choose a level-4 mother account under the same level-3 type.',
        type_code: account.type_code,
      });
    }
  }

  private async assertCanDeactivate(account: Account): Promise<void> {
    if (account.is_system) {
      throw new ConflictException({
        code: 'SYSTEM_ACCOUNT_LOCKED',
        message: 'System accounts and types cannot be deactivated.',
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

  /*
   * Net (debit − credit) per account up to today.
   */
  private async balancesOf(bookIds: string[]): Promise<Map<string, Decimal>> {
    const rows = await this.accountsRepository.balances(
      bookIds,
      await this.fiscalService.today(),
    );

    return new Map(
      rows.map((row) => [
        row.account_id,
        new Decimal(row.debit).minus(row.credit),
      ]),
    );
  }

  private buildTree(
    accounts: Account[],
    nets?: Map<string, Decimal>,
  ): AccountTreeNode[] {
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

    if (nets) {
      const fill = (node: AccountTreeNode): Decimal => {
        const net = node.children.reduce(
          (sum, child) => sum.plus(fill(child)),
          nets.get(node.id) ?? new Decimal(0),
        );

        node.balance = (
          node.normal_balance === 'debit' ? net : net.negated()
        ).toFixed(4);

        return net;
      };

      roots.forEach(fill);
    }

    return roots;
  }

  private bookLocked(): ConflictException {
    return new ConflictException({
      code: 'ACC_BOOK_LOCKED',
      message: 'This chart is in automatic mode: it cannot be changed.',
    });
  }

  private accountNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'ACCOUNT_NOT_FOUND',
      message: 'Account was not found.',
    });
  }
}
