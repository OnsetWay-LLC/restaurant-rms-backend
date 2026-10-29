import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { NotificationsService } from '../../notifications/notifications.service';

import {
  MAPPING_KEYS,
  MAPPING_KEY_LABELS,
  MAPPING_KEY_TYPES,
  keysForBook,
} from '../accounting.constants';
import type { MappingKey } from '../accounting.constants';
import { AccountsRepository } from '../accounts/accounts.repository';
import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import type { AccBook } from '../books/books.types';

import type { SetAccountMappingDto } from './dto/set-account-mapping.dto';

import { MappingsRepository } from './mappings.repository';

import type { BookMappingsView } from './mappings.types';

const CONFIGURE = 'acc.account-mapping.configure';

/*
 * FR-ACC-003 + ACC-ENT — the system accounts (posting rules) of every
 * book. Auto / semi charts are mapped to their template accounts when
 * the book opens; a scratch chart maps its own accounts before its
 * first posting.
 */
@Injectable()
export class MappingsService {
  constructor(
    private readonly mappingsRepository: MappingsRepository,
    private readonly notifications: NotificationsService,
    private readonly booksService: BooksService,
    private readonly access: BookAccessService,
    private readonly accountsRepository: AccountsRepository,
  ) {}

  /*
   * GET /accounting/account-mappings?book_branch_id=
   */
  async getMappings(
    bookBranchId: string,
    user?: AuthenticatedUserContext,
  ): Promise<BookMappingsView> {
    if (user) {
      await this.access.assertRead(
        user,
        'acc.chart-of-accounts.view',
        bookBranchId,
      );
    }

    const book = await this.booksService.getBook(bookBranchId);
    const rows = await this.mappingsRepository.findByBook(bookBranchId);
    const keys = keysForBook(book.is_mother);
    const items = keys.map((key) => {
      const row = rows.find((item) => item.mapping_key === key);

      return {
        mapping_key: key,
        label: MAPPING_KEY_LABELS[key],
        account: row
          ? {
              account_id: row.account_id,
              account_code: row.account_code,
              account_name: row.account_name,
            }
          : null,
      };
    });

    return {
      book_branch_id: bookBranchId,
      mode: book.mode,
      editable: this.isEditable(book),
      unmapped_keys: items
        .filter((item) => item.account === null)
        .map((item) => item.mapping_key),
      items,
    };
  }

  /*
   * PUT /accounting/account-mappings/:key (scratch books).
   */
  async setMapping(
    mappingKey: string,
    dto: SetAccountMappingDto,
    user: AuthenticatedUserContext,
  ): Promise<BookMappingsView> {
    const key = this.assertKey(mappingKey);
    const book = await this.booksService.getBook(dto.book_branch_id);

    this.access.assertWrite(
      user,
      CONFIGURE,
      book.branch_id,
      await this.booksService.motherBranchIdOrNull(),
    );

    if (!this.isEditable(book)) {
      throw new ConflictException({
        code: 'ACC_MAPPING_LOCKED',
        message: book.linked_to_mother
          ? "A linked copy uses the mother's mappings."
          : 'Auto and semi-auto charts use their fixed system accounts.',
      });
    }

    if (!keysForBook(book.is_mother).includes(key)) {
      throw new UnprocessableEntityException({
        code: 'MAPPING_KEY_NOT_FOR_BOOK',
        message: 'This key is not used in this book.',
      });
    }

    const account = await this.mappingsRepository.findAccount(dto.account_id);

    if (!account || account.book_branch_id !== book.branch_id) {
      throw new NotFoundException({
        code: 'ACCOUNT_NOT_FOUND',
        message: 'Account was not found in this book.',
      });
    }

    if (!account.is_active || account.level !== 4) {
      throw new UnprocessableEntityException({
        code: 'ACCOUNT_NOT_POSTABLE',
        message: 'Only active level-4 accounts can be mapped.',
      });
    }

    if (key === 'accounts_payable' && account.account_type !== 'liability') {
      throw new UnprocessableEntityException({
        code: 'INVALID_PAYABLE_ACCOUNT',
        message: 'accounts_payable must be a liability account.',
      });
    }

    const allowedTypes = MAPPING_KEY_TYPES[key];

    if (
      account.account_type !== 'other' &&
      !(allowedTypes as string[]).includes(account.account_type)
    ) {
      throw new UnprocessableEntityException({
        code: 'MAPPING_ACCOUNT_TYPE_MISMATCH',
        message: `${key} must be mapped to an account of type: ${allowedTypes.join(' / ')}.`,
        mapping_key: key,
        account_type: account.account_type,
        allowed_types: allowedTypes,
      });
    }

    await this.mappingsRepository.knex.transaction(async (trx) => {
      await this.mappingsRepository.upsert(
        trx,
        book.branch_id,
        key,
        account.id,
        user.claims.sub,
      );

      /* the linked copies follow the mother */
      if (book.is_mother) {
        for (const linkedId of await this.booksService.linkedBookIds(trx)) {
          const copy = await this.accountsRepository.findByCode(
            linkedId,
            account.code,
            trx,
          );

          if (copy) {
            await this.mappingsRepository.upsert(
              trx,
              linkedId,
              key,
              copy.id,
              user.claims.sub,
            );
          }
        }
      }
    });

    await this.notifications.resolve(this.notifications.knex, {
      kind: 'account_mapping',
      id: `${key}:${book.branch_id}`,
    });

    return this.getMappings(book.branch_id);
  }

  /*
   * Used by the postings: the account of a key in a book (the book is
   * opened with the mother's mode when needed).
   * Unmapped → 422 ACCOUNT_MAPPING_MISSING (BR-ACC-03).
   */
  /*
   * For optional accounts: the mapped account, or null (no 422) when
   * the book has none.
   */
  findAccountId(
    mappingKey: MappingKey,
    bookBranchId: string,
    trx: Knex.Transaction,
  ): Promise<string | null> {
    return this.mappingsRepository.resolveAccountId(
      mappingKey,
      bookBranchId,
      trx,
    );
  }

  async resolveAccountId(
    mappingKey: MappingKey,
    bookBranchId: string,
    trx: Knex.Transaction,
  ): Promise<string> {
    await this.booksService.ensureBook(trx, bookBranchId);

    const accountId = await this.mappingsRepository.resolveAccountId(
      mappingKey,
      bookBranchId,
      trx,
    );

    if (!accountId) {
      await this.notifyMissing(mappingKey, bookBranchId);

      throw new UnprocessableEntityException({
        code: 'ACCOUNT_MAPPING_MISSING',
        message: `No account is mapped for '${mappingKey}'.`,
        mapping_key: mappingKey,
        book_branch_id: bookBranchId,
      });
    }

    return accountId;
  }

  /*
   * ERP design: a scratch chart posts nothing before every system
   * account is mapped.
   */
  async assertReady(trx: Knex.Transaction, book: AccBook): Promise<void> {
    if (book.mode !== 'scratch') return;

    const mapped = (
      await this.mappingsRepository.findByBook(book.branch_id, trx)
    ).map((row) => row.mapping_key);
    const missing = keysForBook(book.is_mother).filter(
      (key) => !mapped.includes(key),
    );

    if (missing.length > 0) {
      throw new UnprocessableEntityException({
        code: 'ACC_BOOK_MAPPING_INCOMPLETE',
        message:
          'Map every system account of this chart before the first posting.',
        book_branch_id: book.branch_id,
        unmapped_keys: missing,
      });
    }
  }

  private isEditable(book: AccBook): boolean {
    return book.mode === 'scratch' && !book.linked_to_mother;
  }

  /*
   * NTF — the posting is refused; whoever configures the mappings is
   * told (own transaction, so it survives the rollback; once a day per
   * key + book; closed when the key is mapped).
   */
  private async notifyMissing(
    mappingKey: MappingKey,
    bookBranchId: string,
  ): Promise<void> {
    await this.notifications.notifySafe({
      type: 'accounting.mapping_missing',
      params: {
        mapping_key: mappingKey,
        mapping_label: MAPPING_KEY_LABELS[mappingKey],
      },
      entity: {
        kind: 'account_mapping',
        id: `${mappingKey}:${bookBranchId}`,
        label: MAPPING_KEY_LABELS[mappingKey],
      },
      branchId: bookBranchId,
      recipients: {
        permissions: [{ code: CONFIGURE, branchId: bookBranchId }],
      },
      dedupeKey: `accounting.mapping_missing:${mappingKey}:${bookBranchId}:${new Date().toISOString().slice(0, 10)}`,
    });
  }

  private assertKey(mappingKey: string): MappingKey {
    if (!(MAPPING_KEYS as readonly string[]).includes(mappingKey)) {
      throw new NotFoundException({
        code: 'MAPPING_KEY_NOT_FOUND',
        message: 'Unknown mapping key.',
        allowed_keys: MAPPING_KEYS,
      });
    }

    return mappingKey as MappingKey;
  }
}
