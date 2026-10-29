import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { BooksService } from './books.service';
import type { BookView } from './books.types';
import { InitializeBookDto, UpdateBookDto } from './dto/book.dto';

/*
 * ACC-ENT — the books of the mother and the branches.
 */
@Controller('accounting/books')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class BooksController {
  constructor(private readonly booksService: BooksService) {}

  @Get()
  @RequirePermission('acc.chart-of-accounts.view', { scope: 'any' })
  listBooks(
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<BookView[]> {
    return this.booksService.listBooks(currentUser);
  }

  @Post(':branchId/initialize')
  @RequirePermission('acc.coa-mode.choose', { scope: 'tenant' })
  initializeBook(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: InitializeBookDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<BookView> {
    return this.booksService.initializeBook(
      branchId,
      dto,
      currentUser.claims.sub,
    );
  }

  @Patch(':branchId')
  @RequirePermission('acc.coa-mode.choose', { scope: 'tenant' })
  updateBook(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: UpdateBookDto,
  ): Promise<BookView> {
    return this.booksService.updateBook(branchId, dto);
  }
}
