import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';

import { PermissionGuard } from '../../auth/guards/permission.guard';

import { PasswordService } from '../../auth/services/password.service';

import { DatabaseModule } from '../../database/database.module';

import { NotificationsCoreModule } from '../notifications/notifications-core.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { SecurityAccessController } from './security-access.controller';

import { SecurityAccessRepository } from './security-access.repository';

import { SecurityAccessService } from './security-access.service';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    NotificationsCoreModule,
  ],

  controllers: [SecurityAccessController],

  providers: [
    SecurityAccessRepository,

    SecurityAccessService,

    /*
     * Stateless argon2 helper used to hash the initial password
     * when creating users (FR-SEC-001).
     */
    PasswordService,

    /*
     * These guards are used directly
     * by SecurityAccessController.
     */
    JwtAuthGuard,

    PermissionGuard,
  ],

  exports: [SecurityAccessService],
})
export class SecurityAccessModule {}
