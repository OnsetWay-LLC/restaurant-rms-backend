import { Module } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { CrmModule } from '../crm/crm.module';
import { MarketingModule } from '../marketing/marketing.module';
import { MessageProviderRegistry } from '../marketing/providers/provider-registry.service';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { QrCoreModule } from '../pos/qr/qr-core.module';

import { GeoAdminController } from './geo-admin.controller';
import { GeoAdminService } from './geo-admin.service';
import { GeoConsentService } from './geo-consent.service';
import { GeoDeliveryService } from './geo-delivery.service';
import { GeoJobsService } from './geo-jobs.service';
import { GeoMessagingService } from './geo-messaging.service';
import { GeoOffersService } from './geo-offers.service';
import { GeoPassEvents } from './geo-pass-events.service';
import { GeoPassSyncService } from './geo-pass-sync.service';
import { GeoPingService } from './geo-ping.service';
import { GeoPkpassController } from './geo-pkpass.controller';
import { GeoPkpassService } from './geo-pkpass.service';
import { GeoPublicController } from './geo-public.controller';
import { GeoPublicService } from './geo-public.service';
import { GeoQrController } from './geo-qr.controller';
import { GeoRateLimiter } from './geo-rate-limiter.service';
import { GeoReadinessService } from './geo-readiness.service';
import { GeoReportsService } from './geo-reports.service';
import { GeoSettingsService } from './geo-settings.service';
import { GeoWalletAdminController } from './geo-wallet-admin.controller';
import { GeoWalletAssetsService } from './geo-wallet-assets.service';
import { GeoWalletReadinessService } from './geo-wallet-readiness.service';
import { GeoWalletService } from './geo-wallet.service';
import { GeoWebhooksController } from './geo-webhooks.controller';
import { GeoWebhooksService } from './geo-webhooks.service';
import {
  MetaWhatsAppProvider,
  TwilioMessageProvider,
} from './providers/message-adapters';

/*
 * N2_GEO_MKT (+ G1_WALLET_GEO: pass artwork, Apple update web service, void/refresh,
 * readiness checks, SMS / WhatsApp settings) - geo-proximity marketing: opt-in on QR scan (versioned,
 * per-channel consent), vCard + Apple / Google Wallet passes that carry the
 * branch location, a geofence ping for a PWA / app, and real SMS / WhatsApp
 * adapters (Twilio, Meta Cloud API) registered into the marketing module's
 * provider registry. The adapters stay unused until an admin creates and
 * activates a provider row (POST /marketing/providers).
 * Import this module in AppModule (one line).
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    CrmModule,
    MarketingModule,
    QrCoreModule,
  ],
  controllers: [
    GeoPublicController,
    GeoQrController,
    GeoWebhooksController,
    GeoPkpassController,
    GeoAdminController,
    GeoWalletAdminController,
  ],
  providers: [
    GeoRateLimiter,
    GeoSettingsService,
    GeoOffersService,
    GeoDeliveryService,
    GeoConsentService,
    GeoWalletService,
    GeoPublicService,
    GeoPingService,
    GeoWebhooksService,
    GeoReportsService,
    GeoAdminService,
    GeoJobsService,
    GeoPassEvents,
    GeoWalletAssetsService,
    GeoPassSyncService,
    GeoPkpassService,
    GeoWalletReadinessService,
    GeoMessagingService,
    GeoReadinessService,
  ],
})
export class GeoMarketingModule implements OnModuleInit {
  constructor(private readonly registry: MessageProviderRegistry) {}

  onModuleInit(): void {
    this.registry.register(new TwilioMessageProvider('sms'));
    this.registry.register(new TwilioMessageProvider('whatsapp'));
    this.registry.register(new MetaWhatsAppProvider());
  }
}
