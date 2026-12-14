import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import { randomUUID } from 'node:crypto';

import { DatabaseService } from '../database/database.service';

import { RestaurantService } from '../modules/organization/restaurant/restaurant.service';

import { AuthorizationContextService } from './authorization/authorization-context.service';

import { AuthSessionsRepository } from './auth-sessions.repository';

import { AuthUsersRepository } from './auth-users.repository';

import type {
  AuthUserRecord,
  LoginResponse,
  LoginSuccessResponse,
  LogoutSuccessResponse,
  RefreshSuccessResponse,
} from './auth.types';

import { LoginDto } from './dto/login.dto';

import { RefreshTokenDto } from './dto/refresh-token.dto';

import { LoginAttemptsRepository } from './login-attempts.repository';

import { RefreshTokenHistoryRepository } from './refresh-token-history.repository';

import { EmailMfaService } from './services/email-mfa.service';

import { PasswordService } from './services/password.service';

import { SecurityNotifierService } from './services/security-notifier.service';

import { TokenService } from './services/token.service';

type LoginTransactionResult =
  | {
      status: 'authenticated';
      response: LoginSuccessResponse;
    }
  | {
      status: 'invalid_credentials';
    }
  | {
      status: 'account_locked';
      lockedUntil: Date;
    }
  | {
      status: 'mfa_required';
      user: AuthUserRecord;
      deviceId: string | null;
    }
  | {
      status: 'email_not_verified';
    };

type RefreshTransactionResult =
  | {
      status: 'refreshed';
      response: RefreshSuccessResponse;
    }
  | {
      status: 'invalid_refresh_token';
    }
  | {
      status: 'session_revoked';
    }
  | {
      status: 'session_expired';
    }
  | {
      status: 'token_reuse_detected';
    };

@Injectable()
export class AuthService {
  constructor(
    private readonly databaseService: DatabaseService,

    private readonly authUsersRepository: AuthUsersRepository,

    private readonly loginAttemptsRepository: LoginAttemptsRepository,

    private readonly authSessionsRepository: AuthSessionsRepository,

    private readonly refreshTokenHistoryRepository: RefreshTokenHistoryRepository,

    private readonly passwordService: PasswordService,

    private readonly tokenService: TokenService,

    private readonly configService: ConfigService,

    private readonly restaurantService: RestaurantService,

    private readonly authorizationContextService: AuthorizationContextService,

    private readonly emailMfaService: EmailMfaService,

    private readonly securityNotifier: SecurityNotifierService,
  ) {}

  async login(loginDto: LoginDto, clientIp?: string): Promise<LoginResponse> {
    const maxLoginAttempts = Number(
      this.configService.get<string>('AUTH_MAX_LOGIN_ATTEMPTS') ?? '5',
    );

    const lockoutMinutes = Number(
      this.configService.get<string>('AUTH_LOCKOUT_MINUTES') ?? '15',
    );

    const restaurant = await this.restaurantService.getProfile();

    const result = await this.databaseService
      .getConnection()
      .transaction<LoginTransactionResult>(async (trx) => {
        const now = new Date();

        const user = await this.authUsersRepository.findByEmailForUpdate(
          loginDto.email,
          trx,
        );

        if (!user) {
          await this.loginAttemptsRepository.create(
            {
              user_id: null,
              identifier: loginDto.email,
              succeeded: false,
              counts_toward_lockout: false,
              factor: 'password',
              ip_address: clientIp ?? null,
              device_id: loginDto.device_id ?? null,
            },
            trx,
          );

          return {
            status: 'invalid_credentials',
          };
        }

        if (user.locked_until && user.locked_until.getTime() > now.getTime()) {
          await this.loginAttemptsRepository.create(
            {
              user_id: user.id,
              identifier: loginDto.email,
              succeeded: false,
              counts_toward_lockout: false,
              factor: 'password',
              ip_address: clientIp ?? null,
              device_id: loginDto.device_id ?? null,
            },
            trx,
          );

          return {
            status: 'account_locked',
            lockedUntil: user.locked_until,
          };
        }

        if (user.status !== 'active' || !user.password_hash) {
          await this.loginAttemptsRepository.create(
            {
              user_id: user.id,
              identifier: loginDto.email,
              succeeded: false,
              counts_toward_lockout: false,
              factor: 'password',
              ip_address: clientIp ?? null,
              device_id: loginDto.device_id ?? null,
            },
            trx,
          );

          return {
            status: 'invalid_credentials',
          };
        }

        const passwordMatches = await this.passwordService.verify(
          user.password_hash,
          loginDto.password,
        );

        if (!passwordMatches) {
          await this.loginAttemptsRepository.create(
            {
              user_id: user.id,
              identifier: loginDto.email,
              succeeded: false,
              counts_toward_lockout: true,
              factor: 'password',
              ip_address: clientIp ?? null,
              device_id: loginDto.device_id ?? null,
            },
            trx,
          );

          const windowStart = new Date(
            now.getTime() - lockoutMinutes * 60 * 1000,
          );

          const lastSuccessfulAttemptAt =
            await this.loginAttemptsRepository.findLastSuccessfulAttemptAtByUser(
              user.id,
              trx,
              'password',
            );

          const countFrom =
            lastSuccessfulAttemptAt &&
            lastSuccessfulAttemptAt.getTime() > windowStart.getTime()
              ? lastSuccessfulAttemptAt
              : windowStart;

          const failedAttempts =
            await this.loginAttemptsRepository.countRecentFailedAttemptsByUser(
              user.id,
              countFrom,
              trx,
              'password',
            );

          const shouldLock = failedAttempts >= maxLoginAttempts;

          const lockedUntil = shouldLock
            ? new Date(now.getTime() + lockoutMinutes * 60 * 1000)
            : null;

          await this.authUsersRepository.updateFailedLoginState(
            user.id,
            failedAttempts,
            lockedUntil,
            trx,
          );

          if (lockedUntil) {
            await this.securityNotifier.accountLocked(
              trx,
              user,
              lockedUntil,
              'password',
            );
          }

          return {
            status: 'invalid_credentials',
          };
        }

        /*
         * Mandatory email verification: correct password but the
         * email was never verified → sign-in refused.
         * Checked after the password so it does not reveal accounts.
         */
        if (!user.email_verified_at) {
          await this.loginAttemptsRepository.create(
            {
              user_id: user.id,
              identifier: loginDto.email,
              succeeded: false,
              counts_toward_lockout: false,
              factor: 'password',
              ip_address: clientIp ?? null,
              device_id: loginDto.device_id ?? null,
            },
            trx,
          );

          return {
            status: 'email_not_verified',
          };
        }

        const authorizationContext =
          await this.authorizationContextService.getContext(user.id, trx);

        const requiresMfa =
          user.mfa_enabled || authorizationContext.requires_mfa;

        if (requiresMfa) {
          await this.loginAttemptsRepository.create(
            {
              user_id: user.id,
              identifier: loginDto.email,
              succeeded: true,
              counts_toward_lockout: false,
              factor: 'password',
              ip_address: clientIp ?? null,
              device_id: loginDto.device_id ?? null,
            },
            trx,
          );

          await this.authUsersRepository.resetFailedLoginState(user.id, trx);

          return {
            status: 'mfa_required',
            user,
            deviceId: loginDto.device_id ?? null,
          };
        }

        const sessionId = randomUUID();

        const refreshToken = this.tokenService.generateRefreshToken(sessionId);

        const refreshTokenHash =
          this.tokenService.hashRefreshToken(refreshToken);

        const refreshExpiresAt =
          this.tokenService.getRefreshTokenExpiresAt(now);

        const currentBranchId =
          user.default_branch_id &&
          authorizationContext.allowed_branches.includes(user.default_branch_id)
            ? user.default_branch_id
            : null;

        const accessToken = await this.tokenService.generateAccessToken({
          sub: user.id,
          sid: sessionId,
          rid: restaurant.id,
          branch_id: currentBranchId,
          allowed_branches: authorizationContext.allowed_branches,
          roles: authorizationContext.roles,
          perm_hash: authorizationContext.perm_hash,
          mfa: false,
        });

        const session = await this.authSessionsRepository.create(
          {
            id: sessionId,
            user_id: user.id,
            device_id: loginDto.device_id ?? null,
            refresh_token_hash: refreshTokenHash,
            expires_at: refreshExpiresAt,
            ip_address: clientIp ?? null,
            mfa_satisfied_at: null,
          },
          trx,
        );

        await this.loginAttemptsRepository.create(
          {
            user_id: user.id,
            identifier: loginDto.email,
            succeeded: true,
            counts_toward_lockout: false,
            factor: 'password',
            ip_address: clientIp ?? null,
            device_id: loginDto.device_id ?? null,
          },
          trx,
        );

        await this.authUsersRepository.markLoginSuccessful(user.id, trx);

        await this.securityNotifier.newLogin(
          trx,
          user.id,
          session.id,
          loginDto.device_id ?? null,
          clientIp ?? null,
        );

        return {
          status: 'authenticated',

          response: {
            access_token: accessToken.token,

            refresh_token: refreshToken,

            expires_at: accessToken.expires_at.toISOString(),

            session_id: session.id,

            user: {
              id: user.id,
              email: user.email,
              full_name: user.full_name,
              default_branch_id: user.default_branch_id,
              must_change_password: user.must_change_password,
              mfa_enabled: user.mfa_enabled,
            },
          },
        };
      });

    if (result.status === 'invalid_credentials') {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password.',
      });
    }

    if (result.status === 'email_not_verified') {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        code: 'EMAIL_NOT_VERIFIED',
        message:
          'Your email is not verified. Please use the link sent to your email.',
      });
    }

    if (result.status === 'account_locked') {
      throw new HttpException(
        {
          statusCode: HttpStatus.LOCKED,

          code: 'SEC_ACCOUNT_LOCKED',

          message: 'Account is temporarily locked.',

          locked_until: result.lockedUntil.toISOString(),
        },
        HttpStatus.LOCKED,
      );
    }

    if (result.status === 'mfa_required') {
      const emailChallenge = await this.emailMfaService.issueCode(result.user);

      const challenge = await this.tokenService.generateMfaChallengeToken({
        sub: result.user.id,

        rid: restaurant.id,

        device_id: result.deviceId,

        challenge_id: emailChallenge.challenge_id,

        action: 'verify',
      });

      return {
        mfa_required: true,

        mfa_action: 'verify',

        method: 'email',

        destination: emailChallenge.destination,

        challenge_token: challenge.token,

        challenge_expires_at: challenge.expires_at.toISOString(),

        code_expires_at: emailChallenge.expires_at,
      };
    }

    return result.response;
  }

  async refresh(
    refreshTokenDto: RefreshTokenDto,
  ): Promise<RefreshSuccessResponse> {
    const refreshToken = refreshTokenDto.refresh_token;

    const parsedRefreshToken =
      this.tokenService.parseRefreshToken(refreshToken);

    if (!parsedRefreshToken) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,
        message: 'Invalid refresh token.',
      });
    }

    const restaurant = await this.restaurantService.getProfile();

    const result = await this.databaseService
      .getConnection()
      .transaction<RefreshTransactionResult>(async (trx) => {
        const now = new Date();

        const session = await this.authSessionsRepository.findByIdForUpdate(
          parsedRefreshToken.session_id,
          trx,
        );

        if (!session) {
          return {
            status: 'invalid_refresh_token',
          };
        }

        const incomingTokenHash =
          this.tokenService.hashRefreshToken(refreshToken);

        const isCurrentRefreshToken = this.tokenService.refreshTokenMatchesHash(
          refreshToken,
          session.refresh_token_hash,
        );

        if (!isCurrentRefreshToken) {
          const consumedToken =
            await this.refreshTokenHistoryRepository.findBySessionAndTokenHash(
              session.id,
              incomingTokenHash,
              trx,
            );

          if (consumedToken) {
            await this.authSessionsRepository.revokeAllByUser(
              session.user_id,
              'system:refresh-token-reuse',
              trx,
            );

            return {
              status: 'token_reuse_detected',
            };
          }

          return {
            status: 'invalid_refresh_token',
          };
        }

        if (session.revoked_at) {
          return {
            status: 'session_revoked',
          };
        }

        if (session.expires_at.getTime() <= now.getTime()) {
          return {
            status: 'session_expired',
          };
        }

        const user = await this.authUsersRepository.findById(
          session.user_id,
          trx,
        );

        if (!user || user.status !== 'active') {
          await this.authSessionsRepository.revoke(
            session.id,
            'system:user-inactive',
            trx,
          );

          return {
            status: 'session_revoked',
          };
        }

        const authorizationContext =
          await this.authorizationContextService.getContext(user.id, trx);

        const requiresMfa =
          user.mfa_enabled || authorizationContext.requires_mfa;

        if (requiresMfa && !session.mfa_satisfied_at) {
          await this.authSessionsRepository.revoke(
            session.id,
            'system:mfa-required',
            trx,
          );

          return {
            status: 'session_revoked',
          };
        }

        await this.refreshTokenHistoryRepository.createConsumed(
          {
            session_id: session.id,

            token_hash: session.refresh_token_hash,

            expires_at: session.expires_at,
          },
          trx,
        );

        const newRefreshToken = this.tokenService.generateRefreshToken(
          session.id,
        );

        const newRefreshTokenHash =
          this.tokenService.hashRefreshToken(newRefreshToken);

        await this.authSessionsRepository.updateRefreshTokenHash(
          session.id,
          newRefreshTokenHash,
          trx,
        );

        const currentBranchId =
          user.default_branch_id &&
          authorizationContext.allowed_branches.includes(user.default_branch_id)
            ? user.default_branch_id
            : null;

        const accessToken = await this.tokenService.generateAccessToken({
          sub: user.id,

          sid: session.id,

          rid: restaurant.id,

          branch_id: currentBranchId,

          allowed_branches: authorizationContext.allowed_branches,

          roles: authorizationContext.roles,

          perm_hash: authorizationContext.perm_hash,

          mfa: session.mfa_satisfied_at !== null,
        });

        return {
          status: 'refreshed',

          response: {
            access_token: accessToken.token,

            refresh_token: newRefreshToken,

            expires_at: accessToken.expires_at.toISOString(),

            session_id: session.id,
          },
        };
      });

    if (result.status === 'token_reuse_detected') {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'SEC_SESSION_REVOKED',

        message: 'Session has been revoked. Please sign in again.',
      });
    }

    if (result.status === 'session_revoked') {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'SEC_SESSION_REVOKED',

        message: 'Session has been revoked.',
      });
    }

    /*
     * B2: a session (a 12-hour PIN session, or a normal one) that reached
     * its end answers with a clear code so the screen asks for a new
     * sign-in instead of retrying.
     */
    if (result.status === 'session_expired') {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'SESSION_EXPIRED',

        message: 'The session has expired. Please sign in again.',
      });
    }

    if (result.status === 'invalid_refresh_token') {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        message: 'Invalid refresh token.',
      });
    }

    return result.response;
  }

  async logout(sessionId: string): Promise<LogoutSuccessResponse> {
    await this.authSessionsRepository.revoke(sessionId, 'user:logout');

    return {
      success: true,
    };
  }

  async logoutAll(userId: string): Promise<LogoutSuccessResponse> {
    await this.authSessionsRepository.revokeAllByUser(
      userId,
      'user:logout-all',
    );

    return {
      success: true,
    };
  }

  /*
   * Sign-in of the restaurant owner coming from Central Activation (the
   * hand-off token was already verified by the caller). Same session and MFA
   * rules as a password login, but no password: Central vouched for the
   * email. The owner is not allowed to skip MFA.
   */
  async loginByHandoff(
    userId: string,
    clientIp?: string,
  ): Promise<LoginResponse> {
    const restaurant = await this.restaurantService.getProfile();

    const result = await this.databaseService
      .getConnection()
      .transaction<LoginTransactionResult>(async (trx) => {
        const now = new Date();

        const user = await this.authUsersRepository.findByIdForUpdate(
          userId,
          trx,
        );

        if (!user || user.status !== 'active' || !user.email_verified_at) {
          return { status: 'invalid_credentials' };
        }

        const authorizationContext =
          await this.authorizationContextService.getContext(user.id, trx);

        if (user.mfa_enabled || authorizationContext.requires_mfa) {
          return { status: 'mfa_required', user, deviceId: null };
        }

        const sessionId = randomUUID();

        const refreshToken = this.tokenService.generateRefreshToken(sessionId);

        const currentBranchId =
          user.default_branch_id &&
          authorizationContext.allowed_branches.includes(user.default_branch_id)
            ? user.default_branch_id
            : null;

        const accessToken = await this.tokenService.generateAccessToken({
          sub: user.id,
          sid: sessionId,
          rid: restaurant.id,
          branch_id: currentBranchId,
          allowed_branches: authorizationContext.allowed_branches,
          roles: authorizationContext.roles,
          perm_hash: authorizationContext.perm_hash,
          mfa: false,
        });

        const session = await this.authSessionsRepository.create(
          {
            id: sessionId,
            user_id: user.id,
            device_id: null,
            refresh_token_hash:
              this.tokenService.hashRefreshToken(refreshToken),
            expires_at: this.tokenService.getRefreshTokenExpiresAt(now),
            ip_address: clientIp ?? null,
            mfa_satisfied_at: null,
          },
          trx,
        );

        await this.authUsersRepository.markLoginSuccessful(user.id, trx);

        return {
          status: 'authenticated',
          response: {
            access_token: accessToken.token,
            refresh_token: refreshToken,
            expires_at: accessToken.expires_at.toISOString(),
            session_id: session.id,
            user: {
              id: user.id,
              email: user.email,
              full_name: user.full_name,
              default_branch_id: user.default_branch_id,
              must_change_password: user.must_change_password,
              mfa_enabled: user.mfa_enabled,
            },
          },
        };
      });

    if (result.status === 'mfa_required') {
      const emailChallenge = await this.emailMfaService.issueCode(result.user);

      const challenge = await this.tokenService.generateMfaChallengeToken({
        sub: result.user.id,
        rid: restaurant.id,
        device_id: null,
        challenge_id: emailChallenge.challenge_id,
        action: 'verify',
      });

      return {
        mfa_required: true,
        mfa_action: 'verify',
        method: 'email',
        destination: emailChallenge.destination,
        challenge_token: challenge.token,
        challenge_expires_at: challenge.expires_at.toISOString(),
        code_expires_at: emailChallenge.expires_at,
      };
    }

    if (result.status !== 'authenticated') {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,
        code: 'INVALID_CREDENTIALS',
        message: 'Sign-in is not allowed for this user.',
      });
    }

    return result.response;
  }

  /*
   * First password of an owner created by Central (no password yet). Only
   * works while there is no password, so it can never replace a real one.
   */
  async setInitialPassword(
    userId: string,
    newPassword: string,
  ): Promise<{ success: true }> {
    const hash = await this.passwordService.hash(newPassword);

    const updated = await this.databaseService
      .getConnection()('sec_users')
      .withSchema('app')
      .where({ id: userId })
      .whereNull('password_hash')
      .update({
        password_hash: hash,
        password_changed_at: new Date(),
        must_change_password: false,
      });

    if (updated === 0) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        code: 'PASSWORD_ALREADY_SET',
        message: 'A password is already set. Use change password.',
      });
    }

    return { success: true };
  }
}
