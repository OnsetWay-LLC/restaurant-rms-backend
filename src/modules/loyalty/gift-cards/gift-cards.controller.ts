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
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { requireKey } from '../common/loyalty-util';
import {
  ActivateGiftCardDto,
  BalanceInquiryDto,
  CardReasonDto,
  CashRefundDto,
  CreateGiftCardBatchDto,
  CreateGiftCardTypeDto,
  ExtendGiftCardDto,
  IssueGiftCardDto,
  ListGiftCardsQueryDto,
  ReloadGiftCardDto,
  UpdateGiftCardTypeDto,
  VoidGiftCardDto,
} from '../dto/gift-card.dto';
import { PageQueryDto } from '../dto/loyalty.dto';

import { GiftCardsService } from './gift-cards.service';

/* declared first in the module: "types" must not be read as a card id */
@Controller('gift-cards/types')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class GiftCardTypesController {
  constructor(private readonly cards: GiftCardsService) {}

  @Get()
  @RequirePermission('giftcard.view', { scope: 'any' })
  list(@Query('active') active: string | undefined) {
    return this.cards.listTypes(active === 'true');
  }

  @Post()
  @RequirePermission('giftcard.batch.manage', { scope: 'any' })
  create(
    @Body() dto: CreateGiftCardTypeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.cards.createType(dto, user);
  }

  @Patch(':id')
  @RequirePermission('giftcard.batch.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateGiftCardTypeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.cards.updateType(id, dto, user);
  }
}

@Controller('gift-cards/batches')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class GiftCardBatchesController {
  constructor(private readonly cards: GiftCardsService) {}

  @Get()
  @RequirePermission('giftcard.batch.manage', { scope: 'any' })
  list(@Query() query: PageQueryDto) {
    return this.cards.listBatches(query.page ?? 1, query.limit ?? 50);
  }

  @Post()
  @RequirePermission('giftcard.batch.manage', { scope: 'any' })
  create(
    @Body() dto: CreateGiftCardBatchDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.cards.createBatch(dto, user);
  }

  /* the printer's file: numbers and barcode values, never a PIN */
  @Get(':id/export')
  @RequirePermission('giftcard.batch.manage', { scope: 'any' })
  async exportBatch(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const csv = await this.cards.exportBatch(id, user);

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="gift-card-batch-${id}.csv"`,
    );

    return csv;
  }
}

@Controller('gift-cards')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class GiftCardsController {
  constructor(private readonly cards: GiftCardsService) {}

  /* sells a card and activates it; the PIN is in the answer once */
  @Post()
  @RequirePermission('giftcard.issue', { scope: 'any' })
  issue(
    @Body() dto: IssueGiftCardDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.cards.issue(dto, requireKey(key), user, scope);
  }

  @Get()
  @RequirePermission('giftcard.view', { scope: 'any' })
  list(@Query() query: ListGiftCardsQueryDto) {
    return this.cards.list(query);
  }

  /* balance inquiry: number + PIN (the PIN is counted, 5 wrong = 30 min lock) */
  @Post('actions/balance')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('giftcard.redeem', { scope: 'any' })
  balance(@Body() dto: BalanceInquiryDto) {
    return this.cards.balanceInquiry(dto);
  }

  /* a scanner or camera read the barcode */
  @Get('scan/:code')
  @RequirePermission('giftcard.redeem', { scope: 'any' })
  scan(@Param('code') code: string, @Query('pin') pin: string | undefined) {
    return this.cards.scan(code, pin);
  }

  @Get(':id')
  @RequirePermission('giftcard.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.cards.get(id);
  }

  @Get(':id/transactions')
  @RequirePermission('giftcard.view', { scope: 'any' })
  transactions(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PageQueryDto,
  ) {
    return this.cards.transactions(id, query.page ?? 1, query.limit ?? 50);
  }

  @Post(':id/actions/activate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('giftcard.issue', { scope: 'any' })
  activate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ActivateGiftCardDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.cards.activate(id, dto, requireKey(key), user, scope);
  }

  @Post(':id/actions/reload')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('giftcard.reload', { scope: 'any' })
  reload(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReloadGiftCardDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.cards.reload(id, dto, requireKey(key), user, scope);
  }

  @Post(':id/actions/block')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('giftcard.block', { scope: 'any' })
  block(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CardReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.cards.block(id, dto.reason, true, user);
  }

  @Post(':id/actions/unblock')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('giftcard.block', { scope: 'any' })
  unblock(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CardReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.cards.block(id, dto.reason, false, user);
  }

  @Post(':id/actions/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('giftcard.block', { scope: 'any' })
  voidCard(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidGiftCardDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.cards.voidCard(id, dto.reason, dto.terminal_id, user, scope);
  }

  /* lost card: block it and move the balance to a new card */
  @Post(':id/actions/replace')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('giftcard.block', { scope: 'any' })
  replace(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CardReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.cards.replace(id, dto.reason, user);
  }

  @Post(':id/actions/cash-refund')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('giftcard.cash_refund', { scope: 'any' })
  cashRefund(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CashRefundDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.cards.cashRefund(id, dto, requireKey(key), user, scope);
  }

  @Post(':id/actions/extend')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('giftcard.block', { scope: 'any' })
  extend(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExtendGiftCardDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.cards.extend(id, dto, user);
  }
}
