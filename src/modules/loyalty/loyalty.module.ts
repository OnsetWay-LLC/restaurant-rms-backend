import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { AccountingModule } from '../accounting/accounting.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { LoyaltyAccountingService } from './accounting/loyalty-accounting.service';
import {
  GiftCardBatchesController,
  GiftCardsController,
  GiftCardTypesController,
} from './gift-cards/gift-cards.controller';
import { GiftCardsService } from './gift-cards/gift-cards.service';
import { LoyaltyJobsService } from './jobs/loyalty-jobs.service';
import { PointsEngineService } from './ledger/points-engine.service';
import { PointsLedgerService } from './ledger/points-ledger.service';
import {
  CustomerLoyaltyController,
  LoyaltyRedeemController,
  LoyaltyReportsController,
  LoyaltySettingsController,
  TierGrantsController,
} from './loyalty.controllers';
import { AccountService } from './points/account.service';
import { BonusService } from './points/bonus.service';
import { EarnService } from './points/earn.service';
import { LoyaltyService } from './points/loyalty.service';
import { RedeemService } from './points/redeem.service';
import { RewardsService } from './points/rewards.service';
import { TierService } from './points/tier.service';
import { LoyaltyReportsService } from './reports/loyalty-reports.service';
import { LoyaltyConfigService } from './settings/loyalty-config.service';
import { LoyaltySettingsService } from './settings/loyalty-settings.service';

/*
 * LOY — loyalty points and gift cards. The POS and CRM call LoyaltyService
 * (exported); NOTES.md lists the exact calls. Controllers with static
 * paths come before the ones with `:id`.
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule, AccountingModule],
  controllers: [
    GiftCardTypesController,
    GiftCardBatchesController,
    GiftCardsController,
    LoyaltyReportsController,
    TierGrantsController,
    LoyaltySettingsController,
    LoyaltyRedeemController,
    CustomerLoyaltyController,
  ],
  providers: [
    LoyaltySettingsService,
    LoyaltyAccountingService,
    PointsLedgerService,
    PointsEngineService,
    TierService,
    BonusService,
    EarnService,
    RedeemService,
    RewardsService,
    AccountService,
    LoyaltyService,
    LoyaltyConfigService,
    LoyaltyReportsService,
    GiftCardsService,
    LoyaltyJobsService,
  ],
  exports: [
    LoyaltyService,
    LoyaltySettingsService,
    GiftCardsService,
    TierService,
  ],
})
export class LoyaltyModule {}
