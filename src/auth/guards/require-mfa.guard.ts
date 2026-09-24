import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';

import type { Request } from 'express';

import type { AuthenticatedUserContext } from '../authenticated-user.types';

type AuthenticatedRequest = Request & {
  auth?: AuthenticatedUserContext;
};

@Injectable()
export class RequireMfaGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();

    const auth = request.auth;

    if (!auth) {
      throw new Error('RequireMfaGuard must run after JwtAuthGuard.');
    }

    if (!auth.claims.mfa || !auth.session.mfa_satisfied_at) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,

        code: 'MFA_REQUIRED',

        message: 'This operation requires MFA.',
      });
    }

    return true;
  }
}
