import { Module } from '@nestjs/common';

import { AccountingModule } from '../accounting/accounting.module';
import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { AddressesService } from './addresses/addresses.service';
import { CrmAuditReadService } from './common/crm-audit-read.service';
import { CrmAuditService } from './common/crm-audit.service';
import {
  AddressesController,
  CrmHealthController,
  CrmSettingsController,
  CustomerMergeController,
  DsarController,
  NotesController,
  OccasionsController,
  RetentionController,
  SegmentsController,
  WalletController,
} from './crm-extra.controllers';
import { CrmAuditController, CrmConsentController } from './crm-x1.controllers';
import { PrivacyService } from './dsar/privacy.service';
import { MergeService } from './merge/merge.service';
import { NotesService } from './notes/notes.service';
import { OccasionsService } from './occasions/occasions.service';
import { SegmentsService } from './segments/segments.service';
import { CrmSettingsService } from './settings/crm-settings.service';
import { CrmJobsService } from './stats/crm-jobs.service';
import { CrmStatsService } from './stats/crm-stats.service';
import { WalletService } from './wallet/wallet.service';
import { CustomersController } from './customers/customers.controller';
import { CustomersService } from './customers/customers.service';
import { PreferencesController } from './preferences/preferences.controller';
import { PreferencesService } from './preferences/preferences.service';
import { VipController } from './vip/vip.controller';
import { VipService } from './vip/vip.service';
import { VisitsController } from './visits/visits.controller';
import { VisitsService } from './visits/visits.service';

/*
 * CRM — customer files, allergies, VIP tiers and visits (CRM-1).
 * VipController comes before CustomersController: its static
 * "customers/vip-tiers" routes must win over "customers/:id".
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule, AccountingModule],
  controllers: [
    VipController,
    PreferencesController,
    VisitsController,
    AddressesController,
    NotesController,
    OccasionsController,
    WalletController,
    SegmentsController,
    CrmHealthController,
    DsarController,
    RetentionController,
    CrmSettingsController,
    CrmConsentController,
    CrmAuditController,
    CustomerMergeController,
    CustomersController,
  ],
  providers: [
    CrmAuditService,
    CrmAuditReadService,
    CustomersService,
    PreferencesService,
    VipService,
    VisitsService,
    AddressesService,
    NotesService,
    OccasionsService,
    WalletService,
    SegmentsService,
    PrivacyService,
    MergeService,
    CrmSettingsService,
    CrmStatsService,
    CrmJobsService,
  ],
  exports: [
    CustomersService,
    VisitsService,
    CrmAuditService,
    WalletService,
    CrmStatsService,
    PrivacyService,
  ],
})
export class CrmModule {}
