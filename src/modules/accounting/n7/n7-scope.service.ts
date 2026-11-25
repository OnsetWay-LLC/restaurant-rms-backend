import { Injectable } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';

/*
 * N7_ACC - one place for the book (branch) scope checks used by fixed
 * assets, posting rules and cost centres. It only wraps the existing
 * BookAccessService rules.
 */
@Injectable()
export class AccScopeService {
  constructor(
    private readonly booksService: BooksService,
    private readonly access: BookAccessService,
  ) {}

  /* ids of the books this user may read with the given permission */
  async readableBookIds(
    user: AuthenticatedUserContext,
    code: string,
  ): Promise<string[]> {
    const views = await this.booksService.listAll();

    return views
      .filter((view) =>
        this.access.canRead(user, code, view.branch_id, view.is_mother),
      )
      .map((view) => view.branch_id);
  }

  assertRead(
    user: AuthenticatedUserContext,
    code: string,
    bookBranchId: string,
  ): Promise<void> {
    return this.access.assertRead(user, code, bookBranchId);
  }

  async assertWrite(
    user: AuthenticatedUserContext,
    code: string,
    bookBranchId: string,
  ): Promise<void> {
    this.access.assertWrite(
      user,
      code,
      bookBranchId,
      await this.booksService.motherBranchIdOrNull(),
    );
  }

  isRestaurantWide(user: AuthenticatedUserContext, code: string): boolean {
    return this.access.isRestaurantWide(user, code);
  }
}
