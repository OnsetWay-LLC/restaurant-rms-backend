import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { MapAddressesService } from './addresses/map-addresses.service';
import { MapRateLimiter } from './common/map-rate-limiter.service';
import { GeoGeocodeController } from './geocode/geo-geocode.controller';
import { GeocodeService } from './geocode/geocode.service';
import { MapJobsService } from './jobs/map-jobs.service';
import { MapLinkController } from './map-link/map-link.controller';
import { MapLinkService } from './map-link/map-link.service';
import { MapAdminController } from './map-admin.controller';
import { MapGeoController } from './map-geo.controller';
import { MapPodController } from './map-pod.controller';
import { MapPublicController } from './map-public.controller';
import { MapTrackingController } from './map-tracking.controller';
import { MAP_OTP_SENDER, MAP_PROVIDERS } from './map.constants';
import { LogMapOtpSender } from './pod/otp-sender';
import { PodService } from './pod/pod.service';
import { DownMapProvider } from './providers/down-map.provider';
import { MapProviderService } from './providers/map-provider.service';
import { MockMapProvider } from './providers/mock-map.provider';
import { RoutingService } from './routing/routing.service';
import { MapSettingsService } from './settings/map-settings.service';
import { TrackingLinksService } from './tracking/tracking-links.service';
import { TrackingService } from './tracking/tracking.service';

/*
 * MAP — map provider abstraction, geocoding cache, distance / ETA / route
 * ordering, live driver tracking (SSE), the public customer tracking link and
 * proof of delivery. Delivery orders are referenced by uuid only; the
 * delivery module injects the exported services (see NOTES.md).
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],
  controllers: [
    MapAdminController,
    MapGeoController,
    MapTrackingController,
    MapPodController,
    MapPublicController,
    MapLinkController,
    GeoGeocodeController,
  ],
  providers: [
    MockMapProvider,
    DownMapProvider,
    {
      provide: MAP_PROVIDERS,
      useFactory: (mock: MockMapProvider, down: DownMapProvider) => [
        mock,
        down,
      ],
      inject: [MockMapProvider, DownMapProvider],
    },
    { provide: MAP_OTP_SENDER, useClass: LogMapOtpSender },
    MapSettingsService,
    MapProviderService,
    GeocodeService,
    RoutingService,
    MapAddressesService,
    TrackingService,
    TrackingLinksService,
    PodService,
    MapRateLimiter,
    MapJobsService,
    MapLinkService,
  ],
  exports: [
    MapSettingsService,
    MapProviderService,
    GeocodeService,
    RoutingService,
    MapAddressesService,
    TrackingService,
    TrackingLinksService,
    PodService,
  ],
})
export class MapModule {}
