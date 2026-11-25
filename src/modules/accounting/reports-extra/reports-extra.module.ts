import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';
import { ReportsRegistryModule } from '../../reports-registry/reports-registry.module';
import { RestaurantModule } from '../../organization/restaurant/restaurant.module';
import { AccountingModule } from '../accounting.module';

import { HubGlService } from './hub-gl.service';
import { HubTaxService } from './hub-tax.service';
import { ReceivablesHubController } from './receivables-hub.controller';
import { ReceivablesHubService } from './receivables-hub.service';
import { ReportHubController } from './report-hub.controller';
import { ReportHubService } from './report-hub.service';

/*
 * R2_REPORT_COVERAGE: report hub (accounting, tax, receivables). Reuses the
 * report services of AccountingModule and the N3 writers of
 * ReportsRegistryModule; adds no table of its own (views + seed 092).
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    AccountingModule,
    ReportsRegistryModule,
  ],
  controllers: [ReportHubController, ReceivablesHubController],
  providers: [
    ReportHubService,
    HubGlService,
    HubTaxService,
    ReceivablesHubService,
  ],
})
export class ReportsExtraModule {}
