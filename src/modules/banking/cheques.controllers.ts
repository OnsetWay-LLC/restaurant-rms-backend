import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import type {
  ChequeBookRow,
  IssuedChequeView,
  Paginated,
} from './banking.types';
import { ChequeBooksService } from './cheques/cheque-books.service';
import { ChequesService } from './cheques/cheques.service';
import { requireKey } from './common/bnk-support.service';
import { ReasonDto } from './dto/banking.dto';
import {
  CancelChequeDto,
  ClearChequeDto,
  CreateChequeBookDto,
  IssueChequeDto,
  ListChequeBooksQueryDto,
  ListChequesQueryDto,
  RescheduleChequeDto,
  StopPaymentDto,
  UpdateChequeBookDto,
} from './dto/cheques.dto';

/* declared before ChequesController so "cheques/books" wins over "cheques/:id" */
@Controller('cheques/books')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ChequeBooksController {
  constructor(private readonly books: ChequeBooksService) {}

  @Get()
  @RequirePermission('chq.cheque-book.view', { scope: 'any' })
  list(
    @Query() query: ListChequeBooksQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<Paginated<ChequeBookRow>> {
    return this.books.list(query, user);
  }

  @Get(':id')
  @RequirePermission('chq.cheque-book.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ChequeBookRow> {
    return this.books.get(id, user);
  }

  @Post()
  @RequirePermission('chq.cheque-book.create', { scope: 'any' })
  create(
    @Body() dto: CreateChequeBookDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ChequeBookRow> {
    return this.books.create(dto, requireKey(key), user);
  }

  @Patch(':id')
  @RequirePermission('chq.cheque-book.create', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateChequeBookDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ChequeBookRow> {
    return this.books.update(id, dto, user);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('chq.cheque-book.cancel', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ChequeBookRow> {
    return this.books.cancel(id, dto.reason, user);
  }
}

@Controller('cheques')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ChequesController {
  constructor(private readonly cheques: ChequesService) {}

  @Get()
  @RequirePermission('chq.check.view', { scope: 'any' })
  list(
    @Query() query: ListChequesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<Paginated<IssuedChequeView>> {
    return this.cheques.list(query, user);
  }

  @Get(':id')
  @RequirePermission('chq.check.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<IssuedChequeView> {
    return this.cheques.get(id, user);
  }

  @Post()
  @RequirePermission('chq.check.create', { scope: 'any' })
  issue(
    @Body() dto: IssueChequeDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<IssuedChequeView> {
    return this.cheques.issue(dto, requireKey(key), user);
  }

  @Patch(':id/due-date')
  @RequirePermission('chq.check.create', { scope: 'any' })
  reschedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RescheduleChequeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<IssuedChequeView> {
    return this.cheques.reschedule(id, dto, user);
  }

  @Post(':id/actions/clear')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('chq.check.clear', { scope: 'any' })
  clear(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ClearChequeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<IssuedChequeView> {
    return this.cheques.clear(id, dto, user);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('chq.check.cancel', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelChequeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<IssuedChequeView> {
    return this.cheques.cancel(id, dto, user);
  }

  @Post(':id/actions/stop-payment')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('chq.check.stop-payment', { scope: 'any' })
  stopPayment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StopPaymentDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<IssuedChequeView> {
    return this.cheques.stopPayment(id, dto, user);
  }
}
