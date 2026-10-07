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

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  BranchMenuQueryDto,
  ComboSlotDto,
  ComboSlotItemDto,
  CreateComboDto,
  ListCombosQueryDto,
  UpdateComboDto,
  UpdateComboSlotDto,
} from './dto/combo.dto';

import { MenuBranchService } from './menu-branch.service';
import { MenuCombosService } from './menu-combos.service';
import type { BranchMenu, ComboDetail } from './menu-combos.types';

/*
 * MNU part A-3 — combos and the branch menu.
 */
@Controller('menu')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MenuCombosController {
  constructor(
    private readonly combosService: MenuCombosService,
    private readonly branchService: MenuBranchService,
  ) {}

  /* ------------------------------ combos -------------------------- */

  @Get('combos')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  list(@Query() query: ListCombosQueryDto): Promise<ComboDetail[]> {
    return this.combosService.list(query);
  }

  @Get('combos/:id')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<ComboDetail> {
    return this.combosService.get(id);
  }

  @Post('combos')
  @RequirePermission('mnu.combo.create', { scope: 'tenant' })
  create(
    @Body() dto: CreateComboDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.create(dto, user.claims.sub);
  }

  @Patch('combos/:id')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateComboDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.update(id, dto, user.claims.sub);
  }

  @Post('combos/:id/slots')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  addSlot(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ComboSlotDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.addSlot(id, dto, user.claims.sub);
  }

  @Patch('combos/:id/slots/:slotId')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  updateSlot(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('slotId', ParseUUIDPipe) slotId: string,
    @Body() dto: UpdateComboSlotDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.updateSlot(id, slotId, dto, user.claims.sub);
  }

  @Delete('combos/:id/slots/:slotId')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  removeSlot(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('slotId', ParseUUIDPipe) slotId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.removeSlot(id, slotId, user.claims.sub);
  }

  @Post('combos/:id/slots/:slotId/items')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  addSlotItem(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('slotId', ParseUUIDPipe) slotId: string,
    @Body() dto: ComboSlotItemDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.addSlotItem(id, slotId, dto, user.claims.sub);
  }

  @Delete('combos/:id/slots/:slotId/items/:itemId')
  @RequirePermission('mnu.combo.update', { scope: 'tenant' })
  removeSlotItem(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('slotId', ParseUUIDPipe) slotId: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComboDetail> {
    return this.combosService.removeSlotItem(
      id,
      slotId,
      itemId,
      user.claims.sub,
    );
  }

  /* ------------------------------ branch menu --------------------- */

  @Get('branch-menu')
  @RequirePermission('mnu.item.view', { scope: 'any' })
  branchMenu(
    @Query() query: BranchMenuQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<BranchMenu> {
    return this.branchService.build(
      query.branch_id,
      query.channel,
      query.include_unavailable === 'true',
      scope,
    );
  }
}
