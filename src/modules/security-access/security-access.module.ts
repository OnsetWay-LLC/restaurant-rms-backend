import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';

import { AuthModule } from '../../auth/auth.module';
import { IdempotencyFingerprintInterceptor } from '../../common/idempotency/idempotency-fingerprint.interceptor';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';

import { PermissionGuard } from '../../auth/guards/permission.guard';

import { PasswordService } from '../../auth/services/password.service';

import { DatabaseModule } from '../../database/database.module';

import { NotificationsCoreModule } from '../notifications/notifications-core.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { FieldSecurityInterceptor } from './field-security.interceptor';
import { FieldSecurityService } from './field-security.service';
import { RoleMatrixService } from './role-matrix.service';
import { SecurityAccessController } from './security-access.controller';
import { SecurityAdvancedController } from './security-advanced.controller';
import { SodInterceptor } from './sod.interceptor';
import { SodService } from './sod.service';

import { SecurityAccessRepository } from './security-access.repository';

import { SecurityAccessService } from './security-access.service';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    NotificationsCoreModule,
  ],

  controllers: [SecurityAccessController, SecurityAdvancedController],

  providers: [
    SecurityAccessRepository,

    SecurityAccessService,

    /* W5: field level security, segregation of duties, role matrix */
    FieldSecurityService,
    SodService,
    RoleMatrixService,
    { provide: APP_INTERCEPTOR, useClass: FieldSecurityInterceptor },
    { provide: APP_INTERCEPTOR, useClass: SodInterceptor },
    /* P3: same Idempotency-Key + different request -> 409 (all modules) */
    { provide: APP_INTERCEPTOR, useClass: IdempotencyFingerprintInterceptor },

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
