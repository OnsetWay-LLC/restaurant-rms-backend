import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  createParamDecorator,
} from '@nestjs/common';

import { DrcAuthService } from './drc-auth.service';
import type { DrcRequest, DrcSessionContext } from './drc.types';

function headerOf(request: DrcRequest): string | undefined {
  const value = request.headers.authorization;

  return Array.isArray(value) ? value[0] : value;
}

/* any DRC session: a guest or a signed-in customer */
@Injectable()
export class DrcSessionGuard implements CanActivate {
  constructor(protected readonly auth: DrcAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<DrcRequest>();

    request.drcSession = await this.auth.resolve(headerOf(request));

    return true;
  }
}

/* a signed-in customer only (a guest gets 403 DRC_LOGIN_REQUIRED) */
@Injectable()
export class DrcCustomerGuard extends DrcSessionGuard {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    await super.canActivate(context);

    const request = context.switchToHttp().getRequest<DrcRequest>();

    if (request.drcSession?.customer_id) return true;

    throw new ForbiddenException({
      code: 'DRC_LOGIN_REQUIRED',
      message: 'Sign in with your phone number to use this.',
    });
  }
}

export const DrcSession = createParamDecorator(
  (_data: unknown, context: ExecutionContext): DrcSessionContext => {
    const request = context.switchToHttp().getRequest<DrcRequest>();

    return request.drcSession as DrcSessionContext;
  },
);
