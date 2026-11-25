import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  AckCommandDto,
  ConsumeReadingDto,
  CreateScaleDto,
  GoodsReceiptCheckDto,
  ItemWeighConfigDto,
  ListItemConfigQueryDto,
  ListScalesQueryDto,
  ManualReadingDto,
  PostReadingsDto,
  ReadingsQueryDto,
  TareDto,
  UpdateScaleDto,
  WeighQueryDto,
} from './dto/scl.dto';
import { SclReadingsService } from './scl-readings.service';
import { SclScalesService } from './scl-scales.service';

/* staff side: registry, tare, weighing for POS / goods receipt, weighed-item settings */
@Controller('devices/scales')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SclScalesController {
  constructor(
    private readonly scales: SclScalesService,
    private readonly readings: SclReadingsService,
  ) {}

  /* ---- static paths first ---- */

  @Get('item-config')
  @RequirePermission('scl.scale.view', { scope: 'any' })
  listItemConfig(@Query() query: ListItemConfigQueryDto) {
    return this.scales.listItemConfig(query);
  }

  @Put('item-config')
  @RequirePermission('scl.scale.manage', { scope: 'any' })
  putItemConfig(
    @Body() dto: ItemWeighConfigDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.scales.upsertItemConfig(dto, user.claims.sub);
  }

  @Delete('item-config/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('scl.scale.manage', { scope: 'any' })
  async removeItemConfig(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    await this.scales.removeItemConfig(id);
  }

  @Post('goods-receipt/check')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('scl.scale.read', { scope: 'any' })
  checkReceipt(
    @Body() dto: GoodsReceiptCheckDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.readings.checkGoodsReceipt(dto, scope);
  }

  @Post('readings/:readingId/actions/consume')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('scl.reading.consume', { scope: 'any' })
  consume(
    @Param('readingId', ParseUUIDPipe) readingId: string,
    @Body() dto: ConsumeReadingDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.readings.consume(
      readingId,
      dto.purpose,
      dto.ref_id ?? null,
      user.claims.sub,
      scope,
    );
  }

  /* ---- registry ---- */

  @Get()
  @RequirePermission('scl.scale.view', { scope: 'any' })
  list(
    @Query() query: ListScalesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.scales.list(query, scope);
  }

  @Post()
  @RequirePermission('scl.scale.manage', { scope: 'any' })
  create(
    @Body() dto: CreateScaleDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.scales.create(dto, user.claims.sub, scope);
  }

  @Get(':id')
  @RequirePermission('scl.scale.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.scales.get(id, scope);
  }

  @Patch(':id')
  @RequirePermission('scl.scale.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateScaleDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.scales.update(id, dto, scope);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('scl.scale.manage', { scope: 'any' })
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<void> {
    await this.scales.remove(id, scope);
  }

  @Post(':id/actions/rotate-token')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('scl.scale.manage', { scope: 'any' })
  rotate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.scales.rotateToken(id, scope);
  }

  @Post(':id/actions/tare')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('scl.scale.read', { scope: 'any' })
  tare(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TareDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.scales.tare(id, dto, user.claims.sub, scope);
  }

  @Post(':id/actions/clear-tare')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('scl.scale.read', { scope: 'any' })
  clearTare(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.scales.clearTare(id, scope);
  }

  @Post(':id/actions/zero')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('scl.scale.read', { scope: 'any' })
  zero(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.scales.zero(id, user.claims.sub, scope);
  }

  /* ---- weighing ---- */

  @Get(':id/weigh')
  @RequirePermission('scl.scale.read', { scope: 'any' })
  weigh(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: WeighQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.readings.weigh(id, query, scope);
  }

  @Get(':id/readings')
  @RequirePermission('scl.scale.view', { scope: 'any' })
  history(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ReadingsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.readings.history(id, query.limit ?? 50, scope);
  }

  @Post(':id/readings/manual')
  @RequirePermission('scl.reading.manual', { scope: 'any' })
  manual(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ManualReadingDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.readings.manual(id, dto, user.claims.sub, scope);
  }
}

/*
 * Bridge agent side: NO JWT. The local agent next to the scale sends the
 * scale token (shown once when the scale is created / rotated) in the
 * X-Scale-Token header.
 */
@Controller('devices/scales')
export class SclBridgeController {
  constructor(
    private readonly scales: SclScalesService,
    private readonly readings: SclReadingsService,
  ) {}

  @Post(':id/readings')
  @HttpCode(HttpStatus.OK)
  async post(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PostReadingsDto,
    @Headers('x-scale-token') token?: string,
  ) {
    const scale = await this.scales.authenticateBridge(id, token);

    return this.readings.ingest(scale, dto);
  }

  @Get(':id/commands')
  async commands(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('x-scale-token') token?: string,
  ) {
    const scale = await this.scales.authenticateBridge(id, token);

    return { items: await this.scales.takePendingCommands(scale.id) };
  }

  @Post(':id/commands/:commandId/ack')
  @HttpCode(HttpStatus.OK)
  async ack(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('commandId', ParseUUIDPipe) commandId: string,
    @Body() dto: AckCommandDto,
    @Headers('x-scale-token') token?: string,
  ) {
    const scale = await this.scales.authenticateBridge(id, token);

    return this.scales.ackCommand(scale.id, commandId, dto.ok, dto.result);
  }
}
