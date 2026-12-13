import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { DatabaseModule } from '../../database/database.module';
import { AccountingModule } from '../accounting/accounting.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { ApprovalsCoreModule } from '../approvals/approvals-core.module';
import { TaxModule } from '../tax/tax.module';

import { DashboardAttentionController } from './attention/dashboard-attention.controller';
import { DashboardAttentionService } from './attention/dashboard-attention.service';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';
import { DashboardOverviewController } from './overview/dashboard-overview.controller';
import { DashboardOverviewService } from './overview/dashboard-overview.service';
import { DashboardPreferencesController } from './preferences/dashboard-preferences.controller';
import { DashboardPreferencesService } from './preferences/dashboard-preferences.service';
import { DashboardWidgetsController } from './widgets/dashboard-widgets.controller';
import { DashboardWidgetsService } from './widgets/dashboard-widgets.service';

/* Read-only KPI endpoints over the existing POS / session / inventory tables. */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    ApprovalsCoreModule,
    TaxModule,
    AccountingModule,
  ],
  controllers: [
    DashboardController,
    DashboardPreferencesController,
    DashboardOverviewController,
    DashboardAttentionController,
    DashboardWidgetsController,
  ],
  providers: [
    DashboardService,
    DashboardPreferencesService,
    DashboardOverviewService,
    DashboardAttentionService,
    DashboardWidgetsService,
    JwtAuthGuard,
    PermissionGuard,
  ],
})
export class DashboardModule {}
