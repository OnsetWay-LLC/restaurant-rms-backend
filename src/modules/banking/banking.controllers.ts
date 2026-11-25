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
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { BankAccountsService } from './bank-accounts/bank-accounts.service';
import type {
  BankAccountView,
  CashDepositView,
  GatewayAccountRow,
  Paginated,
  ReconciliationSessionRow,
  StatementImportRow,
  StatementLineRow,
  UnmatchedItemRow,
  MatchRunResult,
} from './banking.types';
import { requireKey } from './common/bnk-support.service';
import { DepositsService } from './deposits/deposits.service';
import {
  AutoMatchDto,
  CandidatesQueryDto,
  ClassifyUnmatchedDto,
  CreateBankAccountDto,
  CreateCashDepositDto,
  CreateGatewayAccountDto,
  DeactivateBankAccountDto,
  GenerateReconciliationDto,
  ImportStatementDto,
  ListBankAccountsQueryDto,
  ListDepositsQueryDto,
  ListImportsQueryDto,
  ListLinesQueryDto,
  ListMatchesQueryDto,
  ListReportsQueryDto,
  ListUnmatchedQueryDto,
  ManualMatchDto,
  ReasonDto,
  UpdateBankAccountDto,
  UpdateGatewayAccountDto,
} from './dto/banking.dto';
import { MatchingService } from './matching/matching.service';
import type { MatchCandidate, MatchView } from './matching/matching.service';
import { ReconciliationService } from './reconciliation/reconciliation.service';
import type { ReconciliationStatus } from './reconciliation/reconciliation.service';
import { StatementsService } from './statements/statements.service';
import type {
  StatementImportResult,
  UploadedStatementFile,
} from './statements/statements.service';
import { UnmatchedService } from './unmatched/unmatched.service';
import type { UnmatchedWorkRow } from './unmatched/unmatched.service';

const STATEMENT_MAX_BYTES = 5 * 1024 * 1024;
const STATEMENT_UPLOAD = FileInterceptor('file', {
  limits: { fileSize: STATEMENT_MAX_BYTES, files: 1 },
});

@Controller('banking/bank-accounts')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class BankAccountsController {
  constructor(
    private readonly accounts: BankAccountsService,
    private readonly reconciliation: ReconciliationService,
  ) {}

  @Get()
  @RequirePermission('bnk.bank_account.view', { scope: 'any' })
  list(
    @Query() query: ListBankAccountsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<Paginated<BankAccountView>> {
    return this.accounts.list(query, user);
  }

  @Get(':id')
  @RequirePermission('bnk.bank_account.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<BankAccountView> {
    return this.accounts.get(id, user);
  }

  @Get(':id/reconciliation-status')
  @RequirePermission('bnk.reconciliation_report.view', { scope: 'any' })
  status(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ReconciliationStatus> {
    return this.reconciliation.status(id, user);
  }

  @Post()
  @RequirePermission('bnk.bank_account.configure', { scope: 'any' })
  create(
    @Body() dto: CreateBankAccountDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<BankAccountView> {
    return this.accounts.create(dto, user);
  }

  @Patch(':id')
  @RequirePermission('bnk.bank_account.configure', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateBankAccountDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<BankAccountView> {
    return this.accounts.update(id, dto, user);
  }

  @Post(':id/actions/deactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.bank_account.configure', { scope: 'any' })
  deactivate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DeactivateBankAccountDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<BankAccountView> {
    return this.accounts.deactivate(id, dto, user);
  }
}

@Controller('banking/gateway-accounts')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class GatewayAccountsController {
  constructor(private readonly accounts: BankAccountsService) {}

  @Get()
  @RequirePermission('bnk.bank_account.view', { scope: 'any' })
  list(
    @Query('bank_account_id') bankAccountId: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<GatewayAccountRow[]> {
    return this.accounts.listGateways(user, bankAccountId);
  }

  @Post()
  @RequirePermission('bnk.bank_account.configure', { scope: 'any' })
  create(
    @Body() dto: CreateGatewayAccountDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<GatewayAccountRow> {
    return this.accounts.createGateway(dto, user);
  }

  @Patch(':id')
  @RequirePermission('bnk.bank_account.configure', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateGatewayAccountDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<GatewayAccountRow> {
    return this.accounts.updateGateway(id, dto, user);
  }
}

@Controller('banking/cash-deposits')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CashDepositsController {
  constructor(private readonly deposits: DepositsService) {}

  @Get()
  @RequirePermission('bnk.deposit.view', { scope: 'any' })
  list(
    @Query() query: ListDepositsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<Paginated<CashDepositView>> {
    return this.deposits.list(query, user);
  }

  @Get(':id')
  @RequirePermission('bnk.deposit.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CashDepositView> {
    return this.deposits.get(id, user);
  }

  @Post()
  @RequirePermission('bnk.deposit.create', { scope: 'any' })
  create(
    @Body() dto: CreateCashDepositDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CashDepositView> {
    return this.deposits.create(dto, requireKey(key), user);
  }

  @Post(':id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.deposit.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CashDepositView> {
    return this.deposits.approve(id, user);
  }

  @Post(':id/actions/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.deposit.void', { scope: 'any' })
  requestVoid(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CashDepositView> {
    return this.deposits.requestVoid(id, dto.reason, user);
  }

  @Post(':id/actions/void-approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.deposit.void_approve', { scope: 'any' })
  approveVoid(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CashDepositView> {
    return this.deposits.approveVoid(id, user);
  }

  @Post(':id/actions/void-reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.deposit.void_approve', { scope: 'any' })
  rejectVoid(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CashDepositView> {
    return this.deposits.rejectVoid(id, user);
  }
}

@Controller('banking/statement-imports')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class StatementImportsController {
  constructor(
    private readonly statements: StatementsService,
    private readonly matching: MatchingService,
  ) {}

  @Post()
  @RequirePermission('bnk.statement_import.create', { scope: 'any' })
  @UseInterceptors(STATEMENT_UPLOAD)
  upload(
    @UploadedFile() file: UploadedStatementFile | undefined,
    @Body() dto: ImportStatementDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<StatementImportResult> {
    return this.statements.import(file, dto, user);
  }

  @Get()
  @RequirePermission('bnk.statement_import.view', { scope: 'any' })
  list(
    @Query() query: ListImportsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<Paginated<StatementImportRow>> {
    return this.statements.list(query, user);
  }

  @Get(':id')
  @RequirePermission('bnk.statement_import.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<StatementImportRow> {
    return this.statements.get(id, user);
  }

  @Get(':id/lines')
  @RequirePermission('bnk.statement_import.view', { scope: 'any' })
  async lines(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListLinesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ items: StatementLineRow[]; page: number; limit: number }> {
    return {
      items: await this.statements.lines(id, query, user),
      page: query.page ?? 1,
      limit: query.limit ?? 100,
    };
  }

  @Post(':id/actions/auto-match')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.reconciliation.create', { scope: 'any' })
  autoMatch(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AutoMatchDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MatchRunResult> {
    return this.matching.autoMatch(id, dto, user);
  }

  @Post(':id/actions/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.statement_import.create', { scope: 'any' })
  voidImport(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<StatementImportRow> {
    return this.statements.voidImport(id, user);
  }
}

@Controller('banking/reconciliation-matches')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReconciliationMatchesController {
  constructor(private readonly matching: MatchingService) {}

  @Get()
  @RequirePermission('bnk.reconciliation.view', { scope: 'any' })
  list(
    @Query() query: ListMatchesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<Paginated<MatchView>> {
    return this.matching.list(query, user);
  }

  @Get('candidates/:statementLineId')
  @RequirePermission('bnk.reconciliation.view', { scope: 'any' })
  candidates(
    @Param('statementLineId', ParseUUIDPipe) statementLineId: string,
    @Query() query: CandidatesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MatchCandidate[]> {
    return this.matching.candidates(statementLineId, query, user);
  }

  @Post()
  @RequirePermission('bnk.reconciliation.create', { scope: 'any' })
  manual(
    @Body() dto: ManualMatchDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MatchView> {
    return this.matching.manualMatch(dto, user);
  }

  @Post(':id/actions/confirm')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.reconciliation.approve', { scope: 'any' })
  confirm(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MatchView> {
    return this.matching.confirm(id, user);
  }

  @Post(':id/actions/unmatch')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.reconciliation.create', { scope: 'any' })
  unmatch(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MatchView> {
    return this.matching.unmatch(id, dto.reason, user);
  }
}

@Controller('banking/unmatched-items')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class UnmatchedItemsController {
  constructor(private readonly unmatched: UnmatchedService) {}

  @Get()
  @RequirePermission('bnk.unmatched_item.view', { scope: 'any' })
  list(
    @Query() query: ListUnmatchedQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<Paginated<UnmatchedWorkRow>> {
    return this.unmatched.list(query, user);
  }

  @Get(':id')
  @RequirePermission('bnk.unmatched_item.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<UnmatchedItemRow> {
    return this.unmatched.get(id, user);
  }

  /* classify a statement line (creates the item) */
  @Post()
  @RequirePermission('bnk.unmatched_item.update', { scope: 'any' })
  classify(
    @Body() dto: ClassifyUnmatchedDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<UnmatchedItemRow> {
    return this.unmatched.classify(dto, null, user);
  }

  @Patch(':id')
  @RequirePermission('bnk.unmatched_item.update', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ClassifyUnmatchedDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<UnmatchedItemRow> {
    return this.unmatched.classify(dto, id, user);
  }

  @Post(':id/actions/post-journal')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.unmatched_item.update', { scope: 'any' })
  postJournal(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<UnmatchedItemRow> {
    return this.unmatched.requestPosting(id, requireKey(key), user);
  }

  @Post(':id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.unmatched_item.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<UnmatchedItemRow> {
    return this.unmatched.approve(id, user);
  }
}

@Controller('banking/reconciliation-reports')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReconciliationReportsController {
  constructor(private readonly reports: ReconciliationService) {}

  @Get()
  @RequirePermission('bnk.reconciliation_report.view', { scope: 'any' })
  list(
    @Query() query: ListReportsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<Paginated<ReconciliationSessionRow>> {
    return this.reports.list(query, user);
  }

  @Post()
  @RequirePermission('bnk.reconciliation_report.export', { scope: 'any' })
  generate(
    @Body() dto: GenerateReconciliationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ReconciliationSessionRow> {
    return this.reports.generate(dto, user);
  }

  @Get(':id')
  @RequirePermission('bnk.reconciliation_report.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ReconciliationSessionRow> {
    return this.reports.get(id, user);
  }

  @Get(':id/export')
  @RequirePermission('bnk.reconciliation_report.view', { scope: 'any' })
  async export(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.reports.export(id, user);

    res.setHeader('Content-Type', file.content_type);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${file.filename}"`,
    );
    res.send(file.content);
  }

  @Post(':id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.reconciliation_report.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ReconciliationSessionRow> {
    return this.reports.approve(id, user);
  }

  @Post(':id/actions/reopen')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('bnk.reconciliation_report.reopen', { scope: 'any' })
  reopen(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ReconciliationSessionRow> {
    return this.reports.reopen(id, dto.reason, user);
  }
}
