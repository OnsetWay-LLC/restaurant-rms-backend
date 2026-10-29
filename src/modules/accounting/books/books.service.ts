import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { keysForBook } from '../accounting.constants';
import type { BookMode, MappingKey } from '../accounting.constants';
import { AccountsRepository } from '../accounts/accounts.repository';
import type { Account } from '../accounts/accounts.types';
import {
  BRANCH_CURRENT_GROUP,
  CHART_ACCOUNTS,
  CHART_GROUPS,
  CHART_TYPES,
  HEAD_OFFICE_CURRENT_GROUP,
  isOtherCode,
} from '../default-chart';
import type { ChartType } from '../default-chart';
import { namesForCode, namesFromTemplate } from '../chart-names.i18n';

import { BookAccessService } from './book-access.service';
import { BooksRepository } from './books.repository';
import type { AccBook, BookView } from './books.types';
import { nextChildCode, scratchCode } from './chart-codes';
import type { CodeRange } from './chart-codes';
import type { InitializeBookDto, UpdateBookDto } from './dto/book.dto';

const TYPE_CODES = CHART_TYPES.map((type) => type.code);

/*
 * ACC-ENT — the books (one chart per entity: the mother = the
 * head-office branch, and every branch).
 */
@Injectable()
export class BooksService {
  constructor(
    private readonly booksRepository: BooksRepository,
    private readonly accountsRepository: AccountsRepository,
    private readonly access: BookAccessService,
  ) {}

  /* ----------------------------- read ----------------------------- */

  /*
   * GET /accounting/books — every branch with the state of its book
   * (only the branches the user may see).
   */
  async listBooks(user: AuthenticatedUserContext): Promise<BookView[]> {
    return (await this.listAll()).filter((view) =>
      this.access.canRead(
        user,
        'acc.chart-of-accounts.view',
        view.branch_id,
        view.is_mother,
      ),
    );
  }

  async getBook(branchId: string, trx?: Knex): Promise<AccBook> {
    const book = await this.booksRepository.findBook(branchId, trx);

    if (!book) {
      throw new UnprocessableEntityException({
        code: 'ACC_BOOK_NOT_INITIALIZED',
        message: 'The chart of accounts of this branch is not set up yet.',
        branch_id: branchId,
      });
    }

    return book;
  }

  findBook(branchId: string, trx?: Knex): Promise<AccBook | undefined> {
    return this.booksRepository.findBook(branchId, trx);
  }

  /*
   * The mother = the head-office branch.
   */
  async motherBranchId(trx?: Knex): Promise<string> {
    const book = await this.booksRepository.findMotherBook(trx);

    if (book) return book.branch_id;

    const branch = await this.booksRepository.findHeadOffice(trx);

    if (!branch) {
      throw new UnprocessableEntityException({
        code: 'ACC_HEAD_OFFICE_MISSING',
        message: 'Mark one branch as the head office first.',
      });
    }

    return branch.id;
  }

  async motherBranchIdOrNull(trx?: Knex): Promise<string | null> {
    try {
      return await this.motherBranchId(trx);
    } catch {
      return null;
    }
  }

  linkedBookIds(trx?: Knex): Promise<string[]> {
    return this.booksRepository.findLinkedBookIds(trx);
  }

  /* --------------------------- initialize ------------------------- */

  /*
   * POST /accounting/books/:branchId/initialize (CFO).
   */
  async initializeBook(
    branchId: string,
    dto: InitializeBookDto,
    actorUserId: string,
  ): Promise<BookView> {
    await this.booksRepository.transaction((trx) =>
      this.createBook(trx, branchId, dto, actorUserId),
    );

    const views = await this.listAll();

    return views.find((view) => view.branch_id === branchId) as BookView;
  }

  /*
   * PATCH /accounting/books/:branchId
   */
  async updateBook(branchId: string, dto: UpdateBookDto): Promise<BookView> {
    await this.getBook(branchId);

    if (dto.cash_account_mode === undefined) {
      throw new BadRequestException({
        code: 'NOTHING_TO_UPDATE',
        message: 'No changes were provided.',
      });
    }

    await this.booksRepository.updateBook(branchId, {
      cash_account_mode: dto.cash_account_mode,
    });

    const views = await this.listAll();

    return views.find((view) => view.branch_id === branchId) as BookView;
  }

  /*
   * Automatic postings: a branch without a book gets the mother's
   * chart when the mother is auto / semi (nothing to choose). A scratch
   * mother needs the CFO's decision first.
   */
  async ensureBook(trx: Knex.Transaction, branchId: string): Promise<AccBook> {
    const book = await this.booksRepository.findBook(branchId, trx);

    if (book) return book;

    const mother = await this.booksRepository.findMotherBook(trx);

    if (!mother || mother.mode === 'scratch') {
      throw new UnprocessableEntityException({
        code: 'ACC_BOOK_NOT_INITIALIZED',
        message: mother
          ? 'The CFO must open the chart of this branch first.'
          : "The CFO must open the mother's chart of accounts first.",
        branch_id: branchId,
      });
    }

    return this.createBook(trx, branchId, { mode: mother.mode }, null);
  }

  /*
   * 1108 — the mother's current account of a branch (created on use).
   */
  async motherCurrentAccount(
    trx: Knex.Transaction,
    branchId: string,
  ): Promise<Account> {
    const motherId = await this.motherBranchId(trx);
    const existing = await this.accountsRepository.findCounterpart(
      motherId,
      branchId,
      trx,
    );

    if (existing) return existing;

    const branch = await this.booksRepository.findBranch(branchId, trx);

    return this.createBranchCurrent(
      trx,
      motherId,
      branchId,
      branch?.name ?? '',
    );
  }

  async listAll(): Promise<BookView[]> {
    const [branches, books, counts, mapped] = await Promise.all([
      this.booksRepository.findBranches(),
      this.booksRepository.findBooks(),
      this.booksRepository.countAccounts(),
      this.booksRepository.mappedKeys(),
    ]);
    const mother = books.find((book) => book.is_mother);

    return branches.map((branch) => {
      const book = books.find((item) => item.branch_id === branch.id);
      const isMother = book?.is_mother ?? branch.is_head_office;
      const done = mapped.get(branch.id) ?? [];
      const unmapped = book
        ? keysForBook(isMother).filter((key) => !done.includes(key))
        : [];

      return {
        branch_id: branch.id,
        branch_name: branch.name,
        is_mother: isMother,
        initialized: book !== undefined,
        mode: book?.mode ?? null,
        linked_to_mother: book?.linked_to_mother ?? false,
        cash_account_mode: book?.cash_account_mode ?? null,
        default_mode: book
          ? book.mode
          : isMother
            ? null
            : (mother?.mode ?? null),
        accounts_count: counts.get(branch.id) ?? 0,
        unmapped_keys: unmapped,
        ready_to_post: book !== undefined && unmapped.length === 0,
      };
    });
  }

  private async createBook(
    trx: Knex.Transaction,
    branchId: string,
    dto: InitializeBookDto,
    actorUserId: string | null,
  ): Promise<AccBook> {
    await this.booksRepository.lock(trx);

    const existing = await this.booksRepository.findBook(branchId, trx);

    if (existing) {
      throw new ConflictException({
        code: 'ACC_BOOK_ALREADY_INITIALIZED',
        message:
          'The chart of this entity is already set up; its mode cannot change.',
        mode: existing.mode,
      });
    }

    const branch = await this.booksRepository.findBranch(branchId, trx);

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    const headOffice = await this.booksRepository.findHeadOffice(trx);

    if (!headOffice) {
      throw new UnprocessableEntityException({
        code: 'ACC_HEAD_OFFICE_MISSING',
        message: 'Mark one branch as the head office first.',
      });
    }

    const isMother = headOffice.id === branchId;
    const mother = isMother
      ? undefined
      : await this.booksRepository.findMotherBook(trx);

    if (!isMother && !mother) {
      throw new UnprocessableEntityException({
        code: 'ACC_MOTHER_BOOK_REQUIRED',
        message: "Open the mother's chart of accounts first.",
      });
    }

    const copy = dto.copy_from_mother === true;

    /*
     * Owner decision (2026-10-22): a branch can inherit the chart the
     * CFO built for the mother — scratch or semi (an auto chart is the
     * template already). The copy keeps the mother's mode.
     */
    if (copy && (isMother || mother?.mode === 'auto')) {
      throw new UnprocessableEntityException({
        code: 'ACC_COPY_NOT_ALLOWED',
        message:
          "Only a branch can copy the mother's chart, and only when the mother's chart is semi-auto or built from scratch.",
      });
    }

    const mode: BookMode | undefined = copy
      ? mother?.mode
      : (dto.mode ?? mother?.mode);

    if (!mode) {
      throw new BadRequestException({
        code: 'ACC_BOOK_MODE_REQUIRED',
        message: 'Choose the chart mode (auto, semi or scratch).',
      });
    }

    const rootCodes =
      mode === 'scratch' && !copy ? this.assertRootCodes(dto.root_codes) : null;

    const book = await this.booksRepository.insertBook(trx, {
      branch_id: branchId,
      is_mother: isMother,
      mode,
      linked_to_mother: copy,
      root_codes: rootCodes,
      created_by: actorUserId,
    });

    if (copy && mother) {
      await this.copyMotherChart(trx, mother.branch_id, branchId, actorUserId);
    } else {
      await this.buildChart(trx, book, rootCodes, actorUserId);
    }

    if (!isMother) {
      await this.addHeadOfficeCurrent(trx, book, actorUserId);
      await this.createBranchCurrent(trx, headOffice.id, branchId, branch.name);
    }

    return book;
  }

  private assertRootCodes(
    rootCodes: Record<string, string> | undefined,
  ): Record<string, string> {
    const invalid = (message: string) =>
      new UnprocessableEntityException({
        code: 'ACC_ROOT_CODES_INVALID',
        message,
        required_types: TYPE_CODES,
      });

    if (!rootCodes) {
      throw invalid('A scratch chart needs the level-1 number of every type.');
    }

    const values: string[] = [];

    for (const type of TYPE_CODES) {
      const value = String(rootCodes[type] ?? '').trim();

      if (!/^[1-9][0-9]{0,5}$/.test(value)) {
        throw invalid(
          `The number of type ${type} must be 1–6 digits (not starting with 0).`,
        );
      }

      values.push(value);
    }

    for (const [index, value] of values.entries()) {
      if (
        values.some(
          (other, otherIndex) =>
            otherIndex !== index &&
            (other === value || other.startsWith(value)),
        )
      ) {
        throw invalid(
          'Type numbers must be unique and none may start with another one.',
        );
      }
    }

    return Object.fromEntries(
      TYPE_CODES.map((type, index) => [type, values[index]]),
    );
  }

  /*
   * Levels 1–3 in every mode; level 4 + mappings in auto / semi.
   */
  private async buildChart(
    trx: Knex.Transaction,
    book: AccBook,
    rootCodes: Record<string, string> | null,
    actorUserId: string | null,
  ): Promise<void> {
    const codeOf = (templateCode: string) =>
      rootCodes ? scratchCode(templateCode, rootCodes) : templateCode;
    const byTemplate = new Map<string, Account>();
    const typeOf = new Map<string, ChartType>(
      CHART_TYPES.map((type) => [type.code, type]),
    );

    for (const type of CHART_TYPES) {
      const account = await this.accountsRepository.insert(trx, {
        book_branch_id: book.branch_id,
        code: codeOf(type.code),
        name: type.name,
        names: namesForCode(type.code, type.name),
        account_type: type.type,
        normal_balance: type.normal,
        statement: type.statement,
        parent_account_id: null,
        level: 1,
        is_postable: false,
        is_system: true,
        type_code: type.code,
        is_other: isOtherCode(type.code, 1),
        is_active: true,
        created_by: actorUserId,
      });

      byTemplate.set(type.code, account);
    }

    for (const group of CHART_GROUPS) {
      const level = group.code.length === 2 ? 2 : 3;
      const parent = byTemplate.get(
        group.code.slice(0, level === 2 ? 1 : 2),
      ) as Account;
      const type = typeOf.get(group.code.slice(0, 1)) as ChartType;

      const account = await this.accountsRepository.insert(trx, {
        book_branch_id: book.branch_id,
        code: codeOf(group.code),
        name: group.name,
        names: namesForCode(group.code, group.name),
        account_type: type.type,
        normal_balance: group.normal ?? parent.normal_balance,
        statement: type.statement,
        parent_account_id: parent.id,
        level,
        is_postable: false,
        is_system: true,
        type_code: group.code,
        is_other: isOtherCode(group.code, level),
        is_active: true,
        created_by: actorUserId,
      });

      byTemplate.set(group.code, account);
    }

    if (book.mode === 'scratch') return;

    for (const node of CHART_ACCOUNTS) {
      if (node.branchOnly) continue;

      const parent = byTemplate.get(node.code.slice(0, 4)) as Account;
      const account = await this.accountsRepository.insert(trx, {
        book_branch_id: book.branch_id,
        code: node.code,
        name: node.name,
        names: namesForCode(node.code, node.name),
        account_type: parent.account_type,
        normal_balance: node.normal ?? parent.normal_balance,
        statement: parent.statement,
        parent_account_id: parent.id,
        level: 4,
        is_postable: true,
        is_system: node.key !== undefined,
        system_key: node.key ?? null,
        type_code: parent.type_code,
        is_other: isOtherCode(node.code, 4),
        is_active: true,
        created_by: actorUserId,
      });

      if (node.key) {
        await this.accountsRepository.insertMapping(
          trx,
          book.branch_id,
          node.key,
          account.id,
          actorUserId,
        );
      }
    }
  }

  /*
   * Linked copy: the mother's chart with the same numbers, names and
   * types, and its mappings. No balance or entry is copied.
   */
  private async copyMotherChart(
    trx: Knex.Transaction,
    motherId: string,
    branchId: string,
    actorUserId: string | null,
  ): Promise<void> {
    const accounts = (
      await this.accountsRepository.findAll(
        { book_branch_ids: [motherId] },
        trx,
      )
    )
      .filter((account) => account.counterpart_branch_id === null)
      .sort((a, b) => a.level - b.level || a.code.localeCompare(b.code));
    const idMap = new Map<string, string>();
    const byCode = new Map<string, string>();

    for (const account of accounts) {
      const created = await this.accountsRepository.insert(trx, {
        book_branch_id: branchId,
        code: account.code,
        name: account.name,
        names: account.names,
        account_type: account.account_type,
        normal_balance: account.normal_balance,
        statement: account.statement,
        parent_account_id: account.parent_account_id
          ? (idMap.get(account.parent_account_id) ?? null)
          : null,
        level: account.level,
        is_postable: account.is_postable,
        is_system: account.is_system,
        system_key: account.system_key,
        type_code: account.type_code,
        is_other: account.is_other,
        from_mother: true,
        is_active: account.is_active,
        created_by: actorUserId,
      });

      idMap.set(account.id, created.id);
      byCode.set(account.code, created.id);
    }

    for (const mapping of await this.booksRepository.mappingCodes(
      motherId,
      trx,
    )) {
      const accountId = byCode.get(mapping.code);

      if (accountId) {
        await this.accountsRepository.insertMapping(
          trx,
          branchId,
          mapping.mapping_key,
          accountId,
          actorUserId,
        );
      }
    }
  }

  /*
   * 2105 — جاري المركز in a branch book (template account in auto /
   * semi; created and mapped by the system in a scratch chart).
   */
  private async addHeadOfficeCurrent(
    trx: Knex.Transaction,
    book: AccBook,
    actorUserId: string | null,
  ): Promise<void> {
    const group = await this.accountsRepository.findTypeNode(
      book.branch_id,
      HEAD_OFFICE_CURRENT_GROUP,
      trx,
    );

    if (!group) return;

    const node = CHART_ACCOUNTS.find(
      (item) => item.key === 'head_office_current',
    );
    const children = await this.accountsRepository.findChildCodes(
      group.id,
      trx,
    );
    const range: CodeRange = book.linked_to_mother ? 'branch' : 'all';
    const code =
      book.mode === 'scratch'
        ? nextChildCode(
            group.code,
            4,
            children.map((c) => c.code),
            range,
          )
        : (node?.code ?? '2105001');

    const account = await this.accountsRepository.insert(trx, {
      book_branch_id: book.branch_id,
      code,
      name: node?.name ?? 'جاري المركز الرئيسي',
      names: namesForCode(
        node?.code ?? '2105001',
        node?.name ?? 'جاري المركز الرئيسي',
      ),
      account_type: group.account_type,
      normal_balance: group.normal_balance,
      statement: group.statement,
      parent_account_id: group.id,
      level: 4,
      is_postable: true,
      is_system: true,
      system_key: 'head_office_current',
      type_code: group.type_code,
      is_other: false,
      is_active: true,
      created_by: actorUserId,
    });

    await this.accountsRepository.insertMapping(
      trx,
      book.branch_id,
      'head_office_current' satisfies MappingKey,
      account.id,
      actorUserId,
    );
  }

  /*
   * 1108xxx — one account per branch in the mother's book.
   */
  private async createBranchCurrent(
    trx: Knex.Transaction,
    motherId: string,
    branchId: string,
    branchName: string,
  ): Promise<Account> {
    const existing = await this.accountsRepository.findCounterpart(
      motherId,
      branchId,
      trx,
    );

    if (existing) return existing;

    const group = await this.accountsRepository.findTypeNode(
      motherId,
      BRANCH_CURRENT_GROUP,
      trx,
    );

    if (!group) {
      throw new UnprocessableEntityException({
        code: 'ACC_BOOK_NOT_INITIALIZED',
        message: "The mother's chart of accounts is not set up yet.",
        branch_id: motherId,
      });
    }

    const children = await this.accountsRepository.findChildCodes(
      group.id,
      trx,
    );
    const linked = await this.booksRepository.findLinkedBookIds(trx);

    const arabicName = branchName.trim().startsWith('فرع')
      ? `جاري ${branchName.trim()}`
      : `جاري فرع ${branchName.trim()}`;

    return this.accountsRepository.insert(trx, {
      book_branch_id: motherId,
      code: nextChildCode(
        group.code,
        4,
        children.map((child) => child.code),
        linked.length > 0 ? 'mother' : 'all',
      ),
      name: arabicName,
      names: namesFromTemplate('branch_current', branchName.trim(), arabicName),
      account_type: group.account_type,
      normal_balance: group.normal_balance,
      statement: group.statement,
      parent_account_id: group.id,
      level: 4,
      is_postable: true,
      is_system: true,
      type_code: group.type_code,
      counterpart_branch_id: branchId,
      is_other: false,
      is_active: true,
      created_by: null,
    });
  }
}
