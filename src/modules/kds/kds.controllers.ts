import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Sse,
  UseGuards,
} from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import { distinctUntilChanged, from, map, switchMap, timer } from 'rxjs';
import type { Observable } from 'rxjs';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  CreatePrinterDto,
  KdsActionDto,
  KdsBranchQueryDto,
  KdsEventsQueryDto,
  KdsMoveTicketDto,
  KdsPriorityDto,
  KdsRushDto,
  KdsTicketsQueryDto,
  KdsVoidRequestDto,
  PrintJobsQueryDto,
  Report86Dto,
  ReportWasteDto,
  ReprintDto,
  UpdateKdsSettingsDto,
  UpdatePrinterDto,
  UpdateStationSettingsDto,
} from './dto/kds.dto';
import { KdsPrintService } from './kds-print.service';
import { KdsSettingsService } from './kds-settings.service';
import { KdsTicketsService } from './kds-tickets.service';

/* FR-KDS-002..005, 009 — tickets, items, courses (routes under /kds). */
@Controller('kds')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class KdsTicketsController {
  constructor(
    private readonly tickets: KdsTicketsService,
    private readonly settings: KdsSettingsService,
    private readonly printing: KdsPrintService,
  ) {}

  @Get('tickets')
  @RequirePermission('kds.ticket.view', { scope: 'any' })
  list(
    @Query() query: KdsTicketsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.list(query, scope);
  }

  /* live screen: the same payload as GET tickets, pushed when it changes */
  @Sse('stream')
  @RequirePermission('kds.ticket.view', { scope: 'any' })
  stream(
    @Query() query: KdsTicketsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Observable<MessageEvent> {
    return timer(0, 2000).pipe(
      switchMap(() => from(this.tickets.list(query, scope))),
      map((snapshot) => JSON.stringify(snapshot.items)),
      distinctUntilChanged(),
      map((data: string) => ({
        type: 'kds',
        data: { items: JSON.parse(data) as object },
      })),
    );
  }

  @Get('tickets/:id')
  @RequirePermission('kds.ticket.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.get(id, scope);
  }

  @Post('tickets/:id/priority')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.ticket.prioritize', { scope: 'any' })
  priority(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KdsPriorityDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.setPriority(id, dto, user, scope);
  }

  @Post('tickets/:id/move')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.ticket.prioritize', { scope: 'any' })
  move(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KdsMoveTicketDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.moveTicket(id, dto, user, scope);
  }

  @Post('tickets/:id/reprint')
  @RequirePermission('kds.print.reprint', { scope: 'any' })
  reprint(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReprintDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.printing.reprintTicket(id, dto, user, scope);
  }

  @Get('events')
  @RequirePermission('kds.ticket.view', { scope: 'any' })
  events(
    @Query() query: KdsEventsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.events(query, scope);
  }

  @Get('overview')
  @RequirePermission('kds.ticket.view', { scope: 'any' })
  overview(
    @Query() query: KdsBranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.settings.overview(query.branch_id, scope);
  }

  @Post('items/:id/start')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.ticket.start', { scope: 'any' })
  start(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KdsActionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.start(id, dto, user, scope);
  }

  @Post('items/:id/ready')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.ticket.bump', { scope: 'any' })
  ready(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KdsActionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.ready(id, dto, user, scope);
  }

  @Post('items/:id/bump')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.ticket.bump', { scope: 'any' })
  bump(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KdsActionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.bump(id, dto, user, scope);
  }

  @Post('items/:id/recall')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.ticket.bump', { scope: 'any' })
  recall(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KdsActionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.recall(id, dto, user, scope);
  }

  @Post('items/:id/void-request')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.ticket.start', { scope: 'any' })
  voidRequest(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KdsVoidRequestDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.requestVoid(id, dto, user, scope);
  }

  @Post('items/:id/void-confirm')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.ticket.void-confirm', { scope: 'any' })
  voidConfirm(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KdsActionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.confirmVoid(id, dto, user, scope);
  }

  @Post('items/:id/void-reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.ticket.void-confirm', { scope: 'any' })
  voidReject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KdsActionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.rejectVoid(id, dto, user, scope);
  }

  @Post('items/:id/report-86')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.item.report-86', { scope: 'any' })
  report86(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: Report86Dto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.report86(id, dto, user, scope);
  }

  @Post('items/:id/report-waste')
  @RequirePermission('kds.item.report-waste', { scope: 'any' })
  reportWaste(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReportWasteDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.reportWaste(id, dto, user, scope);
  }

  @Get('orders/:orderId/courses')
  @RequirePermission('kds.ticket.view', { scope: 'any' })
  courses(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.courses(orderId, scope);
  }

  @Post('orders/:orderId/courses/:course/fire')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.course.fire', { scope: 'any' })
  fire(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Param('course', ParseIntPipe) course: number,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.fireCourse(orderId, course, user, scope);
  }

  @Post('orders/:orderId/courses/:course/hold')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.course.fire', { scope: 'any' })
  hold(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Param('course', ParseIntPipe) course: number,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tickets.holdCourse(orderId, course, user, scope);
  }
}

/* settings, station thresholds, rush mode (FR-KDS-002 / 006) */
@Controller('kds')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class KdsSettingsController {
  constructor(private readonly settings: KdsSettingsService) {}

  @Get('settings')
  @RequirePermission('kds.ticket.view', { scope: 'any' })
  get(@Query() query: KdsBranchQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.settings.getSettings(query.branch_id, scope);
  }

  @Put('settings')
  @RequirePermission('kds.station.configure', { scope: 'any' })
  update(
    @Body() dto: UpdateKdsSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.settings.updateSettings(dto, user.claims.sub, scope);
  }

  @Get('station-settings')
  @RequirePermission('kds.ticket.view', { scope: 'any' })
  stations(
    @Query() query: KdsBranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.settings.listStationSettings(query.branch_id, scope);
  }

  @Put('stations/:id/settings')
  @RequirePermission('kds.station.configure', { scope: 'any' })
  updateStation(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStationSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.settings.updateStationSettings(id, dto, user.claims.sub, scope);
  }

  @Post('stations/:id/rush')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.station.configure', { scope: 'any' })
  rush(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KdsRushDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.settings.setManualRush(id, dto, user.claims.sub, scope);
  }
}

/* FR-KDS-007 — kitchen printers and print jobs */
@Controller('kds')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class KdsPrintController {
  constructor(private readonly printing: KdsPrintService) {}

  @Get('printers')
  @RequirePermission('kds.print.view', { scope: 'any' })
  printers(
    @Query() query: KdsBranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.printing.listPrinters(query.branch_id, scope);
  }

  @Post('printers')
  @RequirePermission('kds.printer.manage', { scope: 'any' })
  createPrinter(
    @Body() dto: CreatePrinterDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.printing.createPrinter(dto, scope);
  }

  @Patch('printers/:id')
  @RequirePermission('kds.printer.manage', { scope: 'any' })
  updatePrinter(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePrinterDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.printing.updatePrinter(id, dto, scope);
  }

  @Post('printers/:id/test')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.printer.manage', { scope: 'any' })
  testPrinter(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.printing.testPrinter(id, scope);
  }

  @Get('print-jobs')
  @RequirePermission('kds.print.view', { scope: 'any' })
  jobs(
    @Query() query: PrintJobsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.printing.listJobs(query, scope);
  }

  /* run the print worker now instead of waiting for the next timer tick */
  @Post('print-jobs/process')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kds.printer.manage', { scope: 'any' })
  async process() {
    return { processed: await this.printing.processDue() };
  }

  @Post('print-jobs/:id/reprint')
  @RequirePermission('kds.print.reprint', { scope: 'any' })
  reprintJob(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReprintDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.printing.reprintJob(id, dto, user, scope);
  }
}
