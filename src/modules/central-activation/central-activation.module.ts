import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

import { AuthModule } from '../../auth/auth.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { DatabaseModule } from '../../database/database.module';
import { NotificationsCoreModule } from '../notifications/notifications-core.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { CentralActivationConfig } from './central-activation.config';
import { CentralActivationController } from './central-activation.controller';
import { CentralActivationRepository } from './central-activation.repository';
import { CentralClient } from './central-client';
import { CentralHandoffService } from './central-handoff.service';
import { CentralIdempotencyService } from './central-idempotency.service';
import { CentralKeysService } from './central-keys.service';
import { CentralLicenseReader } from './central-license.reader';
import { CentralLicenseRepository } from './central-license.repository';
import { CentralLicenseService } from './central-license.service';
import { CentralLimitsService } from './central-limits.service';
import { CentralNoticeService } from './central-notice.service';
import { CentralProvisioningRepository } from './central-provisioning.repository';
import { CentralProvisioningService } from './central-provisioning.service';
import { CentralSignatureGuard } from './central-signature.guard';
import { CentralSyncService } from './central-sync.service';
import { SubscriptionController } from './subscription.controller';
import { SubscriptionService } from './subscription.service';
import { LicenseReadOnlyGuard } from './license-read-only.guard';
import { LicenseStatusController } from './license-status.controller';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    NotificationsCoreModule,
  ],
  controllers: [
    CentralActivationController,
    LicenseStatusController,
    SubscriptionController,
  ],
  providers: [
    CentralActivationConfig,
    CentralActivationRepository,
    CentralLicenseRepository,
    CentralKeysService,
    CentralLicenseReader,
    CentralLicenseService,
    CentralClient,
    CentralLimitsService,
    CentralNoticeService,
    CentralProvisioningRepository,
    CentralProvisioningService,
    CentralSyncService,
    CentralHandoffService,
    SubscriptionService,
    CentralSignatureGuard,
    CentralIdempotencyService,
    LicenseReadOnlyGuard,
    JwtAuthGuard,
    PermissionGuard,
    /* Read-only lock for the whole API (only active in central mode). */
    { provide: APP_GUARD, useClass: LicenseReadOnlyGuard },
  ],
  exports: [
    CentralActivationConfig,
    CentralActivationRepository,
    CentralLicenseReader,
  ],
})
export class CentralActivationModule {}
