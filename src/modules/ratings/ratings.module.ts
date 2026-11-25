import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { NotificationsCoreModule } from '../notifications/notifications-core.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { RatingAdminService } from './ratings-admin.service';
import { RatingAlertsService } from './ratings-alerts.service';
import { RatingAnalyticsService } from './ratings-analytics.service';
import { RatingChannelsService } from './ratings-channels.service';
import { LogRatingDispatcher } from './ratings-dispatch.provider';
import { RatingIngestService } from './ratings-ingest.service';
import { RatingPlatformPartService } from './ratings-platform-part.service';
import { RatingsJobsService } from './ratings-jobs.service';
import { RatingsLimiter } from './ratings-limiter';
import { RatingLinksService } from './ratings-links.service';
import { RatingsPublicController } from './ratings-public.controller';
import { RatingSettingsService } from './ratings-settings.service';
import { RatingSubmitService } from './ratings-submit.service';
import { RTG_DISPATCHER } from './ratings.constants';
import { RatingsController } from './ratings.controllers';
import { RtgDrcSessionGuard } from './rtg-drc-session.guard';

/*
 * RTG - customer ratings of the order, the waiter and each item: receipt link /
 * table QR / DRC order / staff entry / delivery platforms, moderation, replies,
 * alerts, dashboards. Import in AppModule (one line). To send the SMS with the
 * link for real, replace the useClass of RTG_DISPATCHER (see NOTES.md).
 * RatingIngestService is exported for N5_DLV_PLAT.
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    NotificationsCoreModule,
  ],
  controllers: [RatingsPublicController, RatingsController],
  providers: [
    RatingSettingsService,
    RatingLinksService,
    RatingAlertsService,
    RatingSubmitService,
    RatingChannelsService,
    RatingAdminService,
    RatingAnalyticsService,
    RatingIngestService,
    RatingPlatformPartService,
    RatingsLimiter,
    RatingsJobsService,
    RtgDrcSessionGuard,
    { provide: RTG_DISPATCHER, useClass: LogRatingDispatcher },
  ],
  exports: [
    RatingIngestService,
    RatingPlatformPartService,
    RatingLinksService,
    RatingSettingsService,
  ],
})
export class RatingsModule {}
