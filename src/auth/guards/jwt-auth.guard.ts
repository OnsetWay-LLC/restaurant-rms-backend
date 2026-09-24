import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';

import type { Request } from 'express';

import { RestaurantService } from '../../modules/organization/restaurant/restaurant.service';

import { AuthorizationContextService } from '../authorization/authorization-context.service';

import type { AuthenticatedUserContext } from '../authenticated-user.types';

import { AuthSessionsRepository } from '../auth-sessions.repository';

import { AuthUsersRepository } from '../auth-users.repository';

import { TokenService } from '../services/token.service';

type AuthenticatedRequest = Request & {
  auth?: AuthenticatedUserContext;
};

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly tokenService: TokenService,

    private readonly authSessionsRepository: AuthSessionsRepository,

    private readonly authUsersRepository: AuthUsersRepository,

    private readonly authorizationContextService: AuthorizationContextService,

    private readonly restaurantService: RestaurantService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();

    const token = this.extractBearerToken(request.headers.authorization);

    let claims;

    try {
      claims = await this.tokenService.verifyAccessToken(token);
    } catch {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'INVALID_ACCESS_TOKEN',

        message: 'Access token is invalid or expired.',
      });
    }

    /*
     * ======================================================
     * SESSION
     * ======================================================
     */
    const session = await this.authSessionsRepository.findById(claims.sid);

    if (
      !session ||
      session.user_id !== claims.sub ||
      session.revoked_at ||
      session.expires_at.getTime() <= Date.now()
    ) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'SEC_SESSION_REVOKED',

        message: 'Session is invalid or has expired.',
      });
    }

    /*
     * ======================================================
     * USER
     * ======================================================
     */
    const user = await this.authUsersRepository.findById(claims.sub);

    if (!user || user.status !== 'active') {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'USER_INACTIVE',

        message: 'User account is not active.',
      });
    }

    /*
     * ======================================================
     * RESTAURANT IDENTITY
     * ======================================================
     *
     * DB-per-restaurant architecture:
     *
     * rid = restaurant_profile.id
     */
    const restaurant = await this.restaurantService.getProfile();

    if (claims.rid !== restaurant.id) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'INVALID_RESTAURANT_CONTEXT',

        message: 'Invalid restaurant context.',
      });
    }

    /*
     * ======================================================
     * CURRENT AUTHORIZATION
     * ======================================================
     *
     * ما بنثق بالRoles الموجودة
     * في JWT لمدة 15 دقيقة بشكل أعمى.
     *
     * نقرأ الحالة الحالية من DB.
     */
    const authorization = await this.authorizationContextService.getContext(
      user.id,
    );

    /*
     * إذا تغير:
     *
     * Role
     * Permission
     * Scope
     * allow / deny
     *
     * perm_hash تتغير.
     *
     * Token القديمة تصبح Stale.
     */
    if (claims.perm_hash !== authorization.perm_hash) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'AUTHORIZATION_CHANGED',

        message: 'Authorization has changed. Please refresh or sign in again.',
      });
    }

    /*
     * Current branch الموجودة داخل JWT
     * لازم تظل ضمن branches الحالية.
     */
    if (
      claims.branch_id &&
      !authorization.allowed_branches.includes(claims.branch_id)
    ) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'INVALID_BRANCH_CONTEXT',

        message: 'Branch context is no longer allowed.',
      });
    }

    /*
     * إذا الـRole الحالية تتطلب MFA،
     * الـSession نفسها لازم تكون
     * MFA-satisfied.
     */
    if (authorization.requires_mfa && !session.mfa_satisfied_at) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'MFA_REQUIRED',

        message: 'MFA is required for this session.',
      });
    }

    /*
     * JWT تقول mfa=true
     * لكن Session لا تحمل MFA proof؟
     *
     * هذا inconsistency غير مقبول.
     */
    if (claims.mfa && !session.mfa_satisfied_at) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'INVALID_MFA_STATE',

        message: 'Invalid MFA session state.',
      });
    }

    request.auth = {
      claims,
      user,
      session,
      authorization,
    };

    return true;
  }

  private extractBearerToken(authorization: string | undefined): string {
    if (!authorization) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'ACCESS_TOKEN_REQUIRED',

        message: 'Access token is required.',
      });
    }

    const [scheme, token] = authorization.trim().split(/\s+/);

    if (scheme?.toLowerCase() !== 'bearer' || !token) {
      throw new UnauthorizedException({
        statusCode: HttpStatus.UNAUTHORIZED,

        code: 'ACCESS_TOKEN_REQUIRED',

        message: 'A valid Bearer access token is required.',
      });
    }

    return token;
  }
}
