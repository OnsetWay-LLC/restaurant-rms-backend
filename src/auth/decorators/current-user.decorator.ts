import { createParamDecorator, ExecutionContext } from '@nestjs/common';

import type { Request } from 'express';

import type { AuthenticatedUserContext } from '../authenticated-user.types';

type AuthenticatedRequest = Request & {
  auth?: AuthenticatedUserContext;
};

export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthenticatedUserContext => {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();

    if (!request.auth) {
      throw new Error('CurrentUser requires JwtAuthGuard.');
    }

    return request.auth;
  },
);
