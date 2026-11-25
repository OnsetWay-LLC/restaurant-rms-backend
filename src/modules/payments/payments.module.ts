import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { FetchHttpClient } from '../einvoicing/common/http-client';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { PayDrcGatewayAdapter } from './bridge/drc-payment-gateway.adapter';
import { PayPosBridgeService } from './bridge/pay-pos-bridge.service';
import { PciGuard } from './common/pci-guard';
import { PayConfigService } from './config/pay-config.service';
import { PayFeesService } from './config/pay-fees.service';
import { CnxConnectorsService } from './connectors/cnx-connectors.service';
import { CnxExecutorService } from './connectors/cnx-executor.service';
import { CNX_HTTP, FetchCnxHttp } from './connectors/cnx-http';
import { CnxJobsService } from './connectors/cnx-jobs.service';
import { CnxController } from './connectors/cnx.controller';
import { PayIntentEvents } from './intents/pay-intent-events';
import { PayIntentsController } from './intents/pay-intents.controller';
import { PayIntentsService } from './intents/pay-intents.service';
import { PayAdminController } from './pay-admin.controller';
import { PayJobsService } from './pay-jobs.service';
import { PAY_HTTP_CLIENT, PAY_PROVIDERS } from './payments.constants';
import { MockPaymentProvider } from './providers/mock-payment.provider';
import { ProviderRegistryService } from './providers/provider-registry.service';
import { StripePaymentProvider } from './providers/stripe-payment.provider';
import {
  PayReconciliationController,
  PayDisputesController,
} from './reconciliation/pay-reconciliation.controller';
import { PayReconciliationService } from './reconciliation/pay-reconciliation.service';
import {
  SclBridgeController,
  SclScalesController,
} from './scales/scl.controllers';
import { SclReadingsService } from './scales/scl-readings.service';
import { SclScalesService } from './scales/scl-scales.service';
import { PayDisputesService } from './webhooks/pay-disputes.service';
import { PayWebhookController } from './webhooks/pay-webhook.controller';
import { PayWebhookService } from './webhooks/pay-webhook.service';

/*
 * N1_PAY — payment provider layer (Stripe + mock), generic HTTP connectors
 * and weighing scales. POS and DRC use the exported services (see NOTES.md).
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [
    PayAdminController,
    PayIntentsController,
    PayWebhookController,
    PayReconciliationController,
    PayDisputesController,
    CnxController,
    SclScalesController,
    SclBridgeController,
  ],
  providers: [
    { provide: PAY_HTTP_CLIENT, useClass: FetchHttpClient },
    { provide: CNX_HTTP, useClass: FetchCnxHttp },
    MockPaymentProvider,
    StripePaymentProvider,
    {
      provide: PAY_PROVIDERS,
      useFactory: (
        mock: MockPaymentProvider,
        stripe: StripePaymentProvider,
      ) => [stripe, mock],
      inject: [MockPaymentProvider, StripePaymentProvider],
    },
    ProviderRegistryService,
    PciGuard,
    PayConfigService,
    PayFeesService,
    PayIntentEvents,
    PayIntentsService,
    PayWebhookService,
    PayDisputesService,
    PayReconciliationService,
    PayPosBridgeService,
    PayDrcGatewayAdapter,
    PayJobsService,
    CnxConnectorsService,
    CnxExecutorService,
    CnxJobsService,
    SclScalesService,
    SclReadingsService,
  ],
  exports: [
    PayConfigService,
    PayIntentsService,
    PayIntentEvents,
    PayPosBridgeService,
    PayDrcGatewayAdapter,
    CnxConnectorsService,
    CnxExecutorService,
    SclScalesService,
    SclReadingsService,
  ],
})
export class PaymentsModule {}
