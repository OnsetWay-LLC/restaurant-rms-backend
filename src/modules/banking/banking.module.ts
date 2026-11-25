import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { AccountingModule } from '../accounting/accounting.module';
import { NotificationsCoreModule } from '../notifications/notifications-core.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { BankAccountsService } from './bank-accounts/bank-accounts.service';
import {
  BankAccountsController,
  CashDepositsController,
  GatewayAccountsController,
  ReconciliationMatchesController,
  ReconciliationReportsController,
  StatementImportsController,
  UnmatchedItemsController,
} from './banking.controllers';
import {
  ChequeBooksController,
  ChequesController,
} from './cheques.controllers';
import {
  ChequeAlertsService,
  ChequeJobsService,
} from './cheques/cheque-alerts.service';
import { ChequeBooksService } from './cheques/cheque-books.service';
import { ChequeLifecycleService } from './cheques/cheque-lifecycle.service';
import { ChequeReopenService } from './cheques/cheque-reopen.service';
import { ChequesService } from './cheques/cheques.service';
import { BankLockedRangeFilter } from './common/bnk-locked-range.filter';
import { BankingSupportService } from './common/bnk-support.service';
import { DepositsService } from './deposits/deposits.service';
import { MatchingService } from './matching/matching.service';
import {
  ChequeLifecycleController,
  TransfersController,
} from './n8-banking.controllers';
import { ReconciliationService } from './reconciliation/reconciliation.service';
import { StatementsService } from './statements/statements.service';
import { TransfersService } from './transfers/transfers.service';
import { UnmatchedService } from './unmatched/unmatched.service';

/*
 * BNK + CHQ (W1_BANKING) - bank accounts, gateway mapping, cash
 * deposits, statement import, auto-matching, unmatched items,
 * reconciliation reports with the reconciled-range lock, and issued
 * cheques. Journal entries go through the accounting PostingService.
 * ChequeBooksController comes before ChequesController (static
 * "cheques/books" before "cheques/:id").
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    AccountingModule,
    NotificationsCoreModule,
  ],
  controllers: [
    BankAccountsController,
    GatewayAccountsController,
    CashDepositsController,
    StatementImportsController,
    ReconciliationMatchesController,
    UnmatchedItemsController,
    ReconciliationReportsController,
    ChequeBooksController,
    TransfersController,
    ChequeLifecycleController,
    ChequesController,
  ],
  providers: [
    { provide: APP_FILTER, useClass: BankLockedRangeFilter },
    BankingSupportService,
    BankAccountsService,
    DepositsService,
    StatementsService,
    MatchingService,
    UnmatchedService,
    ReconciliationService,
    ChequeBooksService,
    ChequesService,
    TransfersService,
    ChequeReopenService,
    ChequeLifecycleService,
    ChequeAlertsService,
    ChequeJobsService,
  ],
  exports: [BankAccountsService, DepositsService, ChequesService],
})
export class BankingModule {}
