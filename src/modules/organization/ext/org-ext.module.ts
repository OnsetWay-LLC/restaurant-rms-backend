import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';
import { AccountingModule } from '../../accounting/accounting.module';
import { NotificationsCoreModule } from '../../notifications/notifications-core.module';
import { RestaurantModule } from '../restaurant/restaurant.module';

import { AccountRequestsService } from './account-requests/account-requests.service';
import { ActivationService } from './activation/activation.service';
import { OrgAuditService } from './common/org-audit.service';
import { OrgNotifyService } from './common/org-notify.service';
import { ConsolidationService } from './consolidation/consolidation.service';
import { CostCentersService } from './cost-centers/cost-centers.service';
import { DimensionReportService } from './dimensions/dimension-report.service';
import { DimensionsService } from './dimensions/dimensions.service';
import { IntercompanyService } from './intercompany/intercompany.service';
import {
  AccountRequestsController,
  CostCentersController,
  DimensionsController,
  DimensionTagsController,
  OrgSettingsController,
  PoliciesController,
} from './org-ext.controllers';
import {
  ConsolidationController,
  IntercompanyController,
  IntercompanyReconciliationsController,
} from './org-finance.controllers';
import { OrgJobsService } from './org-jobs.service';
import {
  ActivationsController,
  BranchRestructureController,
  HierarchyController,
  PostingGuardController,
  TaxIdentitiesController,
  TaxIdentityAlertsController,
} from './org-structure.controllers';
import { PeriodClosureController } from './period-close/period-close.controller';
import { PeriodClosureService } from './period-close/period-close.service';
import { PoliciesService } from './policies/policies.service';
import { HierarchyService } from './restructure/hierarchy.service';
import { RestructureService } from './restructure/restructure.service';
import { OrgSettingsService } from './settings/org-settings.service';
import { TaxIdentitiesService } from './tax-identities/tax-identities.service';

/*
 * N6_ORG - organization governance on top of branches / departments:
 * account requests (FR-ORG-005), inherited policies with governed override
 * (007-009), cost centres (010), analytical dimensions (011), intercompany
 * and reconciliation (012-013), eliminations and consolidated statements
 * (014-015), dated module activation and the posting guard (017, 020),
 * branch restructure with history (021), branch tax identity (022).
 *
 * Exported for the other modules: PoliciesService.resolve(),
 * ActivationService.check() / assertAllowed(), CostCentersService
 * .assertSelectable(), DimensionsService.setTags(), TaxIdentitiesService
 * .getActive(), HierarchyService.structureAsOf().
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
    OrgSettingsController,
    AccountRequestsController,
    PoliciesController,
    CostCentersController,
    DimensionsController,
    DimensionTagsController,
    IntercompanyController,
    IntercompanyReconciliationsController,
    ConsolidationController,
    ActivationsController,
    PostingGuardController,
    BranchRestructureController,
    HierarchyController,
    TaxIdentitiesController,
    TaxIdentityAlertsController,
    PeriodClosureController,
  ],
  providers: [
    OrgAuditService,
    OrgNotifyService,
    OrgSettingsService,
    AccountRequestsService,
    PoliciesService,
    CostCentersService,
    DimensionsService,
    DimensionReportService,
    IntercompanyService,
    HierarchyService,
    ConsolidationService,
    ActivationService,
    RestructureService,
    TaxIdentitiesService,
    PeriodClosureService,
    OrgJobsService,
  ],
  exports: [
    PoliciesService,
    ActivationService,
    CostCentersService,
    DimensionsService,
    TaxIdentitiesService,
    HierarchyService,
    OrgSettingsService,
  ],
})
export class OrgExtModule {}
