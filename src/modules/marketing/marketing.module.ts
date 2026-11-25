import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { AudienceService } from './audience/audience.service';
import { AutomationsService } from './automations/automations.service';
import { BudgetsService } from './campaigns/budgets.service';
import { CampaignsService } from './campaigns/campaigns.service';
import { ConsentsService } from './consents/consents.service';
import {
  AutomationsController,
  BudgetsController,
  CampaignsController,
  ConsentsController,
  MktSettingsController,
  ProvidersController,
  SuppressionsController,
  TemplatesController,
} from './marketing.controllers';
import {
  PublicTrackingController,
  PublicUnsubscribeController,
  WebhooksController,
} from './marketing-public.controllers';
import { LogProvider } from './providers/log.provider';
import { ProviderConfigsService } from './providers/provider-configs.service';
import { MessageProviderRegistry } from './providers/provider-registry.service';
import { ReportsService } from './reports/reports.service';
import { DispatcherService } from './sending/dispatcher.service';
import { MktJobsService } from './sending/mkt-jobs.service';
import { MktSettingsService } from './settings/settings.service';
import { SuppressionsService } from './suppressions/suppressions.service';
import { TemplatesService } from './templates/templates.service';
import { WebhooksService } from './webhooks/webhooks.service';

/*
 * MKT — marketing campaigns and messaging. Messages leave through the
 * MessageProvider interface (default: the Log provider, which only writes to
 * mkt_message_log). See NOTES.md for the POS / CRM wiring.
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [
    MktSettingsController,
    ProvidersController,
    TemplatesController,
    ConsentsController,
    SuppressionsController,
    CampaignsController,
    AutomationsController,
    BudgetsController,
    PublicUnsubscribeController,
    PublicTrackingController,
    WebhooksController,
  ],
  providers: [
    LogProvider,
    MessageProviderRegistry,
    ProviderConfigsService,
    MktSettingsService,
    TemplatesService,
    ConsentsService,
    SuppressionsService,
    AudienceService,
    BudgetsService,
    CampaignsService,
    DispatcherService,
    AutomationsService,
    ReportsService,
    WebhooksService,
    MktJobsService,
  ],
  exports: [
    ConsentsService,
    SuppressionsService,
    MessageProviderRegistry,
    CampaignsService,
    AutomationsService,
  ],
})
export class MarketingModule {}
