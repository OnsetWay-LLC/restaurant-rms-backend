import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { IsDateString, IsOptional, IsUUID } from 'class-validator';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  CreateSupplierContactDto,
  CreateSupplierItemDto,
  PriceLookupQueryDto,
  UpdateSupplierItemDto,
} from './dto/supplier-item.dto';
import { SupplierItemsService } from './supplier-items.service';
import { SupplierScoringService } from './supplier-scoring.service';

class ScoreQueryDto {
  @IsDateString()
  from!: string;

  @IsDateString()
  to!: string;

  @IsOptional()
  @IsUUID()
  supplier_id?: string;
}

/*
 * FR-PUR-002 / 003 — supplier items & agreed prices, contacts, scoring.
 * Viewing is open to every purchasing role; changes need
 * pur.supplier.update (parent only, like the supplier itself).
 */
@Controller('purchasing')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SupplierItemsController {
  constructor(
    private readonly items: SupplierItemsService,
    private readonly scoring: SupplierScoringService,
  ) {}

  @Get('suppliers/:supplierId/items')
  @RequirePermission('pur.supplier.view', { scope: 'any' })
  list(
    @Param('supplierId', ParseUUIDPipe) supplierId: string,
    @Query('include_inactive') includeInactive?: string,
  ) {
    return this.items.list(supplierId, includeInactive === 'true');
  }

  @Post('suppliers/:supplierId/items')
  @RequirePermission('pur.supplier.update', { scope: 'tenant' })
  create(
    @Param('supplierId', ParseUUIDPipe) supplierId: string,
    @Body() dto: CreateSupplierItemDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.items.create(supplierId, dto, user.claims.sub);
  }

  @Patch('suppliers/:supplierId/items/:id')
  @RequirePermission('pur.supplier.update', { scope: 'tenant' })
  update(
    @Param('supplierId', ParseUUIDPipe) supplierId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSupplierItemDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.items.update(supplierId, id, dto, user.claims.sub);
  }

  @Delete('suppliers/:supplierId/items/:id')
  @RequirePermission('pur.supplier.update', { scope: 'tenant' })
  remove(
    @Param('supplierId', ParseUUIDPipe) supplierId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.items.remove(supplierId, id);
  }

  /* the agreed price of an item, e.g. when the buyer adds a PO line */
  @Get('supplier-items/lookup')
  @RequirePermission('pur.supplier.view', { scope: 'any' })
  lookup(@Query() query: PriceLookupQueryDto) {
    return this.items.lookup(query);
  }

  /* suppliers that sell an item, preferred and cheapest first */
  @Get('supplier-items/by-item/:itemId')
  @RequirePermission('pur.supplier.view', { scope: 'any' })
  byItem(@Param('itemId', ParseUUIDPipe) itemId: string) {
    return this.items.preferredFor(itemId);
  }

  @Get('suppliers/:supplierId/contacts')
  @RequirePermission('pur.supplier.view', { scope: 'any' })
  contacts(@Param('supplierId', ParseUUIDPipe) supplierId: string) {
    return this.items.listContacts(supplierId);
  }

  @Post('suppliers/:supplierId/contacts')
  @RequirePermission('pur.supplier.update', { scope: 'tenant' })
  addContact(
    @Param('supplierId', ParseUUIDPipe) supplierId: string,
    @Body() dto: CreateSupplierContactDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.items.createContact(supplierId, dto, user.claims.sub);
  }

  @Delete('suppliers/:supplierId/contacts/:id')
  @RequirePermission('pur.supplier.update', { scope: 'tenant' })
  deleteContact(
    @Param('supplierId', ParseUUIDPipe) supplierId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.items.deleteContact(supplierId, id);
  }

  /* FR-PUR-003 */
  @Get('suppliers-scoring')
  @RequirePermission('pur.report.view', { scope: 'any' })
  scores(@Query() query: ScoreQueryDto) {
    return this.scoring.scores(query.from, query.to, query.supplier_id);
  }

  @Get('suppliers/:supplierId/score')
  @RequirePermission('pur.report.view', { scope: 'any' })
  score(
    @Param('supplierId', ParseUUIDPipe) supplierId: string,
    @Query() query: ScoreQueryDto,
  ) {
    return this.scoring.scores(query.from, query.to, supplierId);
  }
}
