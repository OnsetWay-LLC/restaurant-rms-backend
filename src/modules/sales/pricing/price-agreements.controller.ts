import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { DatabaseService } from '../../../database/database.service';
import { todayYmd } from '../common/sal-money';
import { setPageHeaders } from '../common/sal-paging';

import {
  CreatePriceAgreementDto,
  ListPriceAgreementsQueryDto,
  ResolvePriceQueryDto,
} from './price-agreements.dto';
import { PriceAgreementsService } from './price-agreements.service';

/* FR-SAL-012 — special prices for corporate customers */
@Controller('sales')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PriceAgreementsController {
  constructor(
    private readonly agreements: PriceAgreementsService,
    private readonly databaseService: DatabaseService,
  ) {}

  @Post('price-agreements')
  @RequirePermission('sal.price_agreement.manage', { scope: 'any' })
  create(
    @Body() dto: CreatePriceAgreementDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.agreements.create(dto, user);
  }

  @Get('price-agreements')
  @RequirePermission('sal.price_agreement.view', { scope: 'any' })
  async list(
    @Query() query: ListPriceAgreementsQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.agreements.list(query);

    setPageHeaders(res, result);

    return result;
  }

  /* the unit price a document line would start with */
  @Get('price-agreements/resolve')
  @RequirePermission('sal.price_agreement.view', { scope: 'any' })
  resolve(@Query() query: ResolvePriceQueryDto) {
    return this.agreements.resolve(
      this.databaseService.getConnection(),
      query.customer_id,
      query.item_id,
      query.date ?? todayYmd(),
    );
  }

  @Get('customers/:id/price-agreements')
  @RequirePermission('sal.price_agreement.view', { scope: 'any' })
  async ofCustomer(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListPriceAgreementsQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.agreements.list({ ...query, customer_id: id });

    setPageHeaders(res, result);

    return result;
  }

  @Post('price-agreements/:id/actions/approve')
  @RequirePermission('sal.price_agreement.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.agreements.approve(id, user);
  }

  @Post('price-agreements/:id/actions/cancel')
  @RequirePermission('sal.price_agreement.manage', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.agreements.cancel(id, user);
  }
}
