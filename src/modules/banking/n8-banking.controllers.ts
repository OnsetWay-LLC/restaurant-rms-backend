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
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import type { Paginated } from './banking.types';
import { ChequeAlertsService } from './cheques/cheque-alerts.service';
import type {
  ChequeAlertConfigRow,
  ChequeAlertLogRow,
  ChequeAlertRunResult,
} from './cheques/cheque-alerts.service';
import { ChequeLifecycleService } from './cheques/cheque-lifecycle.service';
import type {
  BounceWarning,
  ChequeChainItem,
  ChequeLifecycleView,
} from './cheques/cheque-lifecycle.service';
import { requireKey } from './common/bnk-support.service';
import { ReasonDto } from './dto/banking.dto';
import {
  BounceChequeDto,
  BounceWarningQueryDto,
  CreateTransferDto,
  DepositChequeDto,
  ListChequeAlertsQueryDto,
  ListTransfersQueryDto,
  ReplaceChequeDto,
  UpdateChequeAlertConfigDto,
} from './dto/n8-banking.dto';
import { TransfersService } from './transfers/transfers.service';
import type {
  TransferFxPreview,
  TransferRow,
} from './transfers/transfers.service';

/* FR-BNK-004 */
@Controller('banking/transfers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TransfersController {
  constructor(private readonly transfers: TransfersService) {}

  @Get()
  @RequirePermission('bnk.transfer.view', { scope: 'any' })
  list(
    @Query() query: ListTransfersQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<Paginated<TransferRow>> {
    return this.transfers.list(query, user);
  }

  @Get(':id')
  @RequirePermission('bnk.transfer.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TransferRow> {
    return this.transfers.get(id, user);
  }

  /* Z2_FIN: the exchange gain / loss a cross-currency transfer would book (nothing is saved) */
  @Post('actions/preview-fx')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.transfer.view', { scope: 'any' })
  previewFx(
    @Body() dto: CreateTransferDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TransferFxPreview> {
    return this.transfers.previewFx(dto, user);
  }

  @Post()
  @RequirePermission('bnk.transfer.create', { scope: 'any' })
  create(
    @Body() dto: CreateTransferDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TransferRow> {
    return this.transfers.create(dto, requireKey(key), user);
  }

  @Post(':id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.transfer.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TransferRow> {
    return this.transfers.approve(id, user);
  }

  @Post(':id/actions/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.transfer.create', { scope: 'any' })
  requestVoid(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TransferRow> {
    return this.transfers.requestVoid(id, dto.reason, user);
  }

  @Post(':id/actions/void-approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.transfer.approve', { scope: 'any' })
  approveVoid(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TransferRow> {
    return this.transfers.approveVoid(id, user);
  }

  @Post(':id/actions/void-reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.transfer.approve', { scope: 'any' })
  rejectVoid(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<TransferRow> {
    return this.transfers.rejectVoid(id, user);
  }
}

/*
 * FR-CHQ-004/005/007/009 - declared BEFORE ChequesController so the static
 * "cheques/alert-config|alerts|bounce-warning" paths win over "cheques/:id".
 */
@Controller('cheques')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ChequeLifecycleController {
  constructor(
    private readonly lifecycle: ChequeLifecycleService,
    private readonly alerts: ChequeAlertsService,
  ) {}

  @Get('alert-config')
  @RequirePermission('chq.alert-config.view', { scope: 'any' })
  getConfig(): Promise<ChequeAlertConfigRow> {
    return this.alerts.getConfig();
  }

  @Put('alert-config')
  @RequirePermission('chq.alert-config.configure', { scope: 'any' })
  updateConfig(
    @Body() dto: UpdateChequeAlertConfigDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ChequeAlertConfigRow> {
    return this.alerts.updateConfig(dto, user);
  }

  @Get('alerts')
  @RequirePermission('chq.alert.view', { scope: 'any' })
  listAlerts(
    @Query() query: ListChequeAlertsQueryDto,
  ): Promise<Paginated<ChequeAlertLogRow>> {
    return this.alerts.list(query);
  }

  @Post('alerts/actions/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('chq.alert-config.configure', { scope: 'any' })
  runAlerts(): Promise<ChequeAlertRunResult> {
    return this.alerts.run();
  }

  @Get('bounce-warning')
  @RequirePermission('chq.check.view', { scope: 'any' })
  bounceWarning(@Query() query: BounceWarningQueryDto): Promise<BounceWarning> {
    return this.lifecycle.bounceWarning(query.supplier_id);
  }

  @Get(':id/chain')
  @RequirePermission('chq.check.view', { scope: 'any' })
  chain(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ChequeChainItem[]> {
    return this.lifecycle.chain(id, user);
  }

  @Post(':id/actions/deposit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('chq.check.deposit', { scope: 'any' })
  deposit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DepositChequeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ChequeLifecycleView> {
    return this.lifecycle.deposit(id, dto, user);
  }

  @Post(':id/actions/bounce')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('chq.check.bounce', { scope: 'any' })
  bounce(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: BounceChequeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ChequeLifecycleView> {
    return this.lifecycle.bounce(id, dto, user);
  }

  @Post(':id/actions/replace')
  @RequirePermission('chq.check.replace', { scope: 'any' })
  replace(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplaceChequeDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ChequeLifecycleView> {
    return this.lifecycle.replace(id, dto, requireKey(key), user);
  }
}
