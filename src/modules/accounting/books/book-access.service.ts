import { ForbiddenException, HttpStatus, Injectable } from '@nestjs/common';

import { BooksRepository } from './books.repository';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { isBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

/*
 * ACC-ENT — who sees / changes which book (ERP design 2026-10-22):
 * - CFO: every book (tenant role + acc.branch-books.manage).
 * - Mother accountant (tenant role, no acc.branch-books.manage): writes
 *   the mother's book, reads every branch book.
 * - Branch accountant (role assigned on a branch): its branch only.
 * Reading a book = the permission covers that branch. A restaurant-wide
 * role (general manager, auditor…) reads the mother's book only; branch
 * books are read restaurant-wide by the CFO and the mother's accountant
 * (acc.branch-books.manage / acc.coa-consolidated.view). Writing a
 * branch book from a restaurant-wide role needs acc.branch-books.manage.
 */
export const BRANCH_BOOKS_MANAGE = 'acc.branch-books.manage';
export const CONSOLIDATED_VIEW = 'acc.coa-consolidated.view';

const EMPTY: DataScope = {
  all_branches: false,
  branch_ids: [],
  excluded_branch_ids: [],
};

@Injectable()
export class BookAccessService {
  constructor(private readonly booksRepository: BooksRepository) {}

  /*
   * Same precedence as PermissionGuard (scope 'any'), without throwing.
   */
  scopeFor(user: AuthenticatedUserContext, code: string): DataScope {
    let tenantAllow = false;
    let tenantDeny = false;
    const allow = new Set<string>();
    const deny = new Set<string>();

    for (const assignment of user.authorization.assignments) {
      if (assignment.scope_type === 'station') continue;

      for (const grant of assignment.permissions) {
        if (grant.code !== code) continue;

        if (assignment.scope_type === 'tenant') {
          if (grant.effect === 'deny') tenantDeny = true;
          else tenantAllow = true;
          continue;
        }

        if (!assignment.branch_id) continue;

        if (grant.effect === 'deny') deny.add(assignment.branch_id);
        else allow.add(assignment.branch_id);
      }
    }

    if (tenantDeny) return EMPTY;

    if (tenantAllow) {
      return {
        all_branches: true,
        branch_ids: [],
        excluded_branch_ids: [...deny],
      };
    }

    return {
      all_branches: false,
      branch_ids: [...allow].filter((id) => !deny.has(id)),
      excluded_branch_ids: [],
    };
  }

  canRead(
    user: AuthenticatedUserContext,
    code: string,
    bookBranchId: string,
    isMotherBook: boolean,
  ): boolean {
    const scope = this.scopeFor(user, code);

    if (!isBranchInScope(scope, bookBranchId)) return false;

    /* a role assigned on this branch = the branch accountant */
    if (!scope.all_branches || isMotherBook) return true;

    return (
      this.scopeFor(user, BRANCH_BOOKS_MANAGE).all_branches ||
      this.scopeFor(user, CONSOLIDATED_VIEW).all_branches
    );
  }

  async assertRead(
    user: AuthenticatedUserContext,
    code: string,
    bookBranchId: string,
  ): Promise<void> {
    const mother = await this.booksRepository.findMotherBook();

    if (
      !this.canRead(
        user,
        code,
        bookBranchId,
        mother?.branch_id === bookBranchId,
      )
    ) {
      throw this.outOfScope();
    }
  }

  canWrite(
    user: AuthenticatedUserContext,
    code: string,
    bookBranchId: string,
    motherBranchId: string | null,
  ): boolean {
    const scope = this.scopeFor(user, code);

    if (!isBranchInScope(scope, bookBranchId)) return false;

    if (bookBranchId === motherBranchId) return true;

    /* a branch role on this branch = the branch accountant */
    if (!scope.all_branches) return true;

    return this.scopeFor(user, BRANCH_BOOKS_MANAGE).all_branches;
  }

  assertWrite(
    user: AuthenticatedUserContext,
    code: string,
    bookBranchId: string,
    motherBranchId: string | null,
  ): void {
    if (!this.isRestaurantWide(user, code)) {
      if (!this.canWrite(user, code, bookBranchId, motherBranchId)) {
        throw this.outOfScope();
      }

      return;
    }

    if (!this.canWrite(user, code, bookBranchId, motherBranchId)) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        code: 'ACC_BOOK_READ_ONLY',
        message:
          "Branch books are read-only for the mother's accountant; the CFO or the branch accountant changes them.",
      });
    }
  }

  isRestaurantWide(user: AuthenticatedUserContext, code: string): boolean {
    return this.scopeFor(user, code).all_branches;
  }

  private outOfScope(): ForbiddenException {
    return new ForbiddenException({
      statusCode: HttpStatus.FORBIDDEN,
      code: 'SCOPE_OUT_OF_BOUNDS',
      message: 'This book is outside your branch scope.',
    });
  }
}
