import {
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import { randomUUID } from 'node:crypto';

import { DatabaseService } from '../../database/database.service';

import { RestaurantService } from '../../modules/organization/restaurant/restaurant.service';

import { AuthorizationContextService } from '../authorization/authorization-context.service';

import { AuthSessionsRepository } from '../auth-sessions.repository';

import { AuthUsersRepository } from '../auth-users.repository';

import type {
  LoginSuccessResponse,
  MfaChallengeTokenClaims,
  MfaRequiredResponse,
} from '../auth.types';

import { MfaVerifyDto } from '../dto/mfa-verify.dto';

import { LoginAttemptsRepository } from '../login-attempts.repository';

import { EmailMfaService } from './email-mfa.service';

import { SecurityNotifierService } from './security-notifier.service';

import { TokenService } from './token.service';

type MfaVerificationTransactionResult =
  | {
      status: 'authenticated';
      response: LoginSuccessResponse;
    }
  | {
      status: 'invalid_code';
      attemptsRemaining: number;
    }
  | {
      status: 'code_expired';
    }
  | {
      status: 'too_many_attempts';
    }
  | {
      status: 'account_locked';
      lockedUntil: Date;
    }
  | {
      status: 'invalid_challenge';
    };

@Injectable()
export class MfaService {
  constructor(
    private readonly databaseService: DatabaseService,

    private readonly authUsersRepository: AuthUsersRepository,

    private readonly authSessionsRepository: AuthSessionsRepository,

    private readonly loginAttemptsRepository: LoginAttemptsRepository,

    private readonly emailMfaService: EmailMfaService,

    private readonly tokenService: TokenService,

    private readonly authorizationContextService: AuthorizationContextService,

    private readonly restaurantService: RestaurantService,

    private readonly configService: ConfigService,

    private readonly securityNotifier: SecurityNotifierService,
  ) {}

  private async verifyChallenge(
    challengeToken: string,
  ): Promise<MfaChallengeTokenClaims> {
    try {
      return await this.tokenService.verifyMfaChallengeToken(challengeToken);
    } catch {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'INVALID_MFA_CHALLENGE',

        message: 'MFA challenge is invalid or expired.',
      });
    }
  }

  async resend(challengeToken: string): Promise<MfaRequiredResponse> {
    const claims = await this.verifyChallenge(challengeToken);

    if (claims.action !== 'verify') {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,
        code: 'INVALID_MFA_CHALLENGE',
        message: 'Invalid MFA challenge.',
      });
    }

    const restaurant = await this.restaurantService.getProfile();

    if (claims.rid !== restaurant.id) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,
        code: 'INVALID_MFA_CHALLENGE',
        message: 'Invalid MFA challenge.',
      });
    }

    const user = await this.authUsersRepository.findById(claims.sub);

    if (!user || user.status !== 'active') {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,
        code: 'INVALID_MFA_CHALLENGE',
        message: 'Invalid MFA challenge.',
      });
    }

    if (user.locked_until && user.locked_until.getTime() > Date.now()) {
      throw new HttpException(
        {
          statusCode: HttpStatus.LOCKED,
          code: 'SEC_ACCOUNT_LOCKED',
          message: 'Account is temporarily locked.',
          locked_until: user.locked_until.toISOString(),
        },
        HttpStatus.LOCKED,
      );
    }

    const emailChallenge = await this.emailMfaService.resendCode(
      user,
      claims.challenge_id,
    );

    const newChallengeToken = await this.tokenService.generateMfaChallengeToken(
      {
        sub: user.id,

        rid: restaurant.id,

        device_id: claims.device_id,

        challenge_id: emailChallenge.challenge_id,

        action: 'verify',
      },
    );

    return {
      mfa_required: true,

      mfa_action: 'verify',

      method: 'email',

      destination: emailChallenge.destination,

      challenge_token: newChallengeToken.token,

      challenge_expires_at: newChallengeToken.expires_at.toISOString(),

      code_expires_at: emailChallenge.expires_at,
    };
  }

  async verify(
    challengeToken: string,
    dto: MfaVerifyDto,
    clientIp?: string,
  ): Promise<LoginSuccessResponse> {
    const claims = await this.verifyChallenge(challengeToken);

    if (claims.action !== 'verify') {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'INVALID_MFA_CHALLENGE',

        message: 'Invalid MFA challenge.',
      });
    }

    const restaurant = await this.restaurantService.getProfile();

    if (claims.rid !== restaurant.id) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'INVALID_MFA_CHALLENGE',

        message: 'Invalid MFA challenge.',
      });
    }

    const maxMfaAttempts = Number(
      this.configService.get<string>('MFA_EMAIL_OTP_MAX_ATTEMPTS') ?? '5',
    );

    const lockoutMinutes = Number(
      this.configService.get<string>('AUTH_LOCKOUT_MINUTES') ?? '15',
    );

    const result = await this.databaseService
      .getConnection()
      .transaction<MfaVerificationTransactionResult>(async (trx) => {
        const now = new Date();

        const user = await this.authUsersRepository.findByIdForUpdate(
          claims.sub,
          trx,
        );

        if (!user || user.status !== 'active') {
          return {
            status: 'invalid_challenge',
          };
        }

        if (user.locked_until && user.locked_until.getTime() > now.getTime()) {
          return {
            status: 'account_locked',
            lockedUntil: user.locked_until,
          };
        }

        const verification = await this.emailMfaService.verifyCode(
          claims.challenge_id,
          user.id,
          dto.code,
          trx,
        );

        if (verification.status === 'not_found') {
          return {
            status: 'invalid_challenge',
          };
        }

        if (verification.status === 'expired') {
          return {
            status: 'code_expired',
          };
        }

        if (
          verification.status === 'invalid_code' ||
          verification.status === 'too_many_attempts'
        ) {
          await this.loginAttemptsRepository.create(
            {
              user_id: user.id,

              identifier: user.email ?? user.username,

              succeeded: false,

              counts_toward_lockout: true,

              factor: 'mfa',

              ip_address: clientIp ?? null,

              device_id: claims.device_id,
            },
            trx,
          );

          const windowStart = new Date(
            now.getTime() - lockoutMinutes * 60 * 1000,
          );

          const lastSuccessfulMfa =
            await this.loginAttemptsRepository.findLastSuccessfulAttemptAtByUser(
              user.id,
              trx,
              'mfa',
            );

          const countFrom =
            lastSuccessfulMfa &&
            lastSuccessfulMfa.getTime() > windowStart.getTime()
              ? lastSuccessfulMfa
              : windowStart;

          const failedAttempts =
            await this.loginAttemptsRepository.countRecentFailedAttemptsByUser(
              user.id,
              countFrom,
              trx,
              'mfa',
            );

          const shouldLock = failedAttempts >= maxMfaAttempts;

          const lockedUntil = shouldLock
            ? new Date(now.getTime() + lockoutMinutes * 60 * 1000)
            : null;

          await this.authUsersRepository.updateFailedLoginState(
            user.id,
            failedAttempts,
            lockedUntil,
            trx,
          );

          if (shouldLock) {
            await this.securityNotifier.accountLocked(
              trx,
              user,
              lockedUntil!,
              'mfa',
            );

            return {
              status: 'account_locked',
              lockedUntil: lockedUntil!,
            };
          }

          if (verification.status === 'too_many_attempts') {
            return {
              status: 'too_many_attempts',
            };
          }

          return {
            status: 'invalid_code',
            attemptsRemaining: verification.attempts_remaining,
          };
        }

        await this.loginAttemptsRepository.create(
          {
            user_id: user.id,

            identifier: user.email ?? user.username,

            succeeded: true,

            counts_toward_lockout: false,

            factor: 'mfa',

            ip_address: clientIp ?? null,

            device_id: claims.device_id,
          },
          trx,
        );

        await this.authUsersRepository.markMfaEnabled(user.id, trx);

        if (!user.mfa_enabled) {
          await this.securityNotifier.mfaEnabled(trx, user.id);
        }

        const authorizationContext =
          await this.authorizationContextService.getContext(user.id, trx);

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

          mfa: true,
        });

        const session = await this.authSessionsRepository.create(
          {
            id: sessionId,

            user_id: user.id,

            device_id: claims.device_id,

            refresh_token_hash: refreshTokenHash,

            expires_at: refreshExpiresAt,

            ip_address: clientIp ?? null,

            mfa_satisfied_at: now,
          },
          trx,
        );

        await this.authUsersRepository.markLoginSuccessful(user.id, trx);

        await this.securityNotifier.newLogin(
          trx,
          user.id,
          session.id,
          claims.device_id,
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

              mfa_enabled: true,
            },
          },
        };
      });

    if (result.status === 'invalid_code') {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'INVALID_MFA_CODE',

        message: 'Invalid authentication code.',

        attempts_remaining: result.attemptsRemaining,
      });
    }

    if (result.status === 'code_expired') {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'MFA_CODE_EXPIRED',

        message: 'Authentication code has expired.',
      });
    }

    if (result.status === 'too_many_attempts') {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,

          code: 'MFA_TOO_MANY_ATTEMPTS',

          message: 'Too many authentication attempts.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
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

    if (result.status === 'invalid_challenge') {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'INVALID_MFA_CHALLENGE',

        message: 'MFA challenge is invalid or no longer usable.',
      });
    }

    return result.response;
  }
}
