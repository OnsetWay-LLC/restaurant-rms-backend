import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CreateRelocationDto } from './dto/create-relocation.dto';
import { CreateStockMovementDto } from './dto/create-stock-movement.dto';
import { ListStockBalancesQueryDto } from './dto/list-stock-balances-query.dto';
import { ListStockMovementsQueryDto } from './dto/list-stock-movements-query.dto';

import { StockMovementsService } from './stock-movements.service';

@Controller('inventory')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class StockMovementsController {
  constructor(private readonly stockMovementsService: StockMovementsService) {}

  /*
   * FR-INV-001 / 003 / 004 / 005 — create a movement or a reversing
   * movement (reversed_movement_id). Requires Idempotency-Key.
   * Returns the movement group (FEFO may split one request over
   * several batches).
   */
  @Post('movements')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('inv.movement.create', {
    scope: 'any',
  })
  createMovement(
    @Body()
    dto: CreateStockMovementDto,

    @Headers('idempotency-key')
    idempotencyKey: string | undefined,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.stockMovementsService.createMovement(
      dto,
      idempotencyKey,
      currentUser.claims.sub,
      scope,
      currentUser.authorization.assignments,
    );
  }

  /*
   * WHS — move stock between two shelves of one warehouse.
   * Requires Idempotency-Key.
   */
  @Post('relocations')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('inv.movement.create', {
    scope: 'any',
  })
  relocate(
    @Body()
    dto: CreateRelocationDto,

    @Headers('idempotency-key')
    idempotencyKey: string | undefined,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.stockMovementsService.relocate(
      dto,
      idempotencyKey,
      currentUser.claims.sub,
      scope,
      currentUser.authorization.assignments,
    );
  }

  /*
   * FR-INV-001 — movements ledger with filtering and pagination.
   */
  @Get('movements')
  @RequirePermission('inv.movement.view', {
    scope: 'any',
  })
  getMovements(
    @Query()
    query: ListStockMovementsQueryDto,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.stockMovementsService.getMovements(query, scope);
  }

  /*
   * FR-INV-002 — balances filtered by item / branch.
   */
  @Get('balances')
  @RequirePermission('inv.balance.view', {
    scope: 'any',
  })
  getBalances(
    @Query()
    query: ListStockBalancesQueryDto,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.stockMovementsService.getBalances(query, scope);
  }

  /*
   * Pending_Changes E1 — warehouses that hold this item (qty > 0, in
   * the user's scope) with the balance, for the movement dropdown.
   */
  @Get('items/:id/warehouses')
  @RequirePermission('inv.movement.view', {
    scope: 'any',
  })
  getItemStockWarehouses(
    @Param('id', ParseUUIDPipe)
    itemId: string,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.stockMovementsService.getItemStockWarehouses(itemId, scope);
  }

  /*
   * FR-INV-002 — current balance of one item.
   */
  @Get('items/:id/balance')
  @RequirePermission('inv.balance.view', {
    scope: 'any',
  })
  getItemBalance(
    @Param('id', ParseUUIDPipe)
    itemId: string,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.stockMovementsService.getItemBalance(itemId, scope);
  }

  /*
   * FR-INV-006 — inventory value of one item.
   */
  @Get('items/:id/valuation')
  @RequirePermission('inv.valuation.view', {
    scope: 'any',
  })
  getItemValuation(
    @Param('id', ParseUUIDPipe)
    itemId: string,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.stockMovementsService.getItemValuation(itemId, scope);
  }
}
