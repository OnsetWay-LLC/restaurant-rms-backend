import { forwardRef, Module } from '@nestjs/common';

import { JwtModule } from '@nestjs/jwt';

import { DatabaseModule } from '../database/database.module';

import { MailModule } from '../mail/mail.module';

import { NotificationsCoreModule } from '../modules/notifications/notifications-core.module';

import { RestaurantModule } from '../modules/organization/restaurant/restaurant.module';

import { AuthorizationContextService } from './authorization/authorization-context.service';

import { AuthorizationRepository } from './authorization/authorization.repository';

import { AuthController } from './auth.controller';

import { AuthSessionsRepository } from './auth-sessions.repository';

import { AuthService } from './auth.service';

import { AuthUsersRepository } from './auth-users.repository';

import { JwtAuthGuard } from './guards/jwt-auth.guard';

import { PermissionGuard } from './guards/permission.guard';

import { RequireMfaGuard } from './guards/require-mfa.guard';

import { LoginAttemptsRepository } from './login-attempts.repository';

import { MfaChallengesRepository } from './mfa-challenges.repository';

import { MfaController } from './mfa.controller';

import { PasswordResetRepository } from './password-reset.repository';

import { RefreshTokenHistoryRepository } from './refresh-token-history.repository';

import { EmailMfaService } from './services/email-mfa.service';

import { EmailVerificationService } from './services/email-verification.service';

import { EmailVerificationRepository } from './email-verification.repository';

import { MfaService } from './services/mfa.service';

import { PasswordResetService } from './services/password-reset.service';

import { PasswordService } from './services/password.service';

import { SecurityNotifierService } from './services/security-notifier.service';

import { TokenService } from './services/token.service';

@Module({
  imports: [
    DatabaseModule,

    JwtModule.register({}),

    forwardRef(() => RestaurantModule),

    MailModule,

    NotificationsCoreModule,
  ],

  controllers: [AuthController, MfaController],

  providers: [
    AuthService,

    PasswordService,

    AuthUsersRepository,

    LoginAttemptsRepository,

    AuthSessionsRepository,

    RefreshTokenHistoryRepository,

    TokenService,

    AuthorizationRepository,

    AuthorizationContextService,

    EmailMfaService,

    MfaChallengesRepository,

    MfaService,

    PasswordResetService,

    PasswordResetRepository,

    EmailVerificationService,

    EmailVerificationRepository,

    SecurityNotifierService,

    JwtAuthGuard,

    PermissionGuard,

    RequireMfaGuard,
  ],

  exports: [
    AuthService,

    /*
     * Guards
     */
    JwtAuthGuard,
    PermissionGuard,
    RequireMfaGuard,

    /*
     * Dependencies required when another module
     * uses/re-instantiates our authentication guards.
     */
    TokenService,
    AuthSessionsRepository,
    AuthUsersRepository,
    AuthorizationContextService,

    /*
     * Used by SecurityAccessModule to send the verification email
     * when a user is created, and for resend.
     */
    EmailVerificationService,

    /*
     * Security notifications (SecurityAccessModule).
     */
    SecurityNotifierService,
  ],
})
export class AuthModule {}
