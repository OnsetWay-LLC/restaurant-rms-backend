import { HttpException, Injectable } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

import { CentralActivationConfig } from './central-activation.config';
import { CentralLicenseReader } from './central-license.reader';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/*
 * Paths that must keep working when the license is read-only: Central's own
 * calls (it is how a renewal arrives), signing in/out, MFA, and the license
 * status screen.
 */
const EXEMPT_PREFIXES = [
  '/api/v1/internal/v1',
  '/api/v1/auth',
  '/api/v1/security/mfa',
  '/api/v1/license',
  /* renewal and limit requests must work exactly when the license ran out */
  '/api/v1/subscription',
];

/*
 * Global guard (APP_GUARD). Only active with ACTIVATION_MODE=central.
 * A write (POST/PUT/PATCH/DELETE) is answered 423 LICENSE_READ_ONLY when the
 * license is in a read-only state and is enforcing, or when no license has
 * been delivered yet. In observe mode nothing is blocked (banner only).
 * Reads are never blocked.
 */
@Injectable()
export class LicenseReadOnlyGuard implements CanActivate {
  constructor(
    private readonly config: CentralActivationConfig,
    private readonly reader: CentralLicenseReader,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.config.enabled || context.getType() !== 'http') {
      return true;
    }

    const req = context.switchToHttp().getRequest<Request>();

    if (SAFE_METHODS.has(req.method.toUpperCase())) {
      return true;
    }

    const path = (req.originalUrl.split('?')[0] ?? '').replace(/\/+$/, '');

    if (EXEMPT_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))) {
      return true;
    }

    const snapshot = await this.reader.snapshot();

    if (snapshot.evaluation === null) {
      throw new HttpException(
        {
          code: 'LICENSE_READ_ONLY',
          message:
            'No license has been delivered yet; the system is read-only.',
          state: 'no_license',
        },
        423,
      );
    }

    if (snapshot.evaluation.read_only) {
      throw new HttpException(
        {
          code: 'LICENSE_READ_ONLY',
          message:
            'The subscription is not active; the system is read-only until it is renewed.',
          state: snapshot.evaluation.state,
          expires_at: snapshot.evaluation.expires_at,
        },
        423,
      );
    }

    return true;
  }
}
