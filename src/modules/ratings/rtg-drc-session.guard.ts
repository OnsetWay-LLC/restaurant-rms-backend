import { createHash } from 'node:crypto';

import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
  createParamDecorator,
} from '@nestjs/common';

import { DatabaseService } from '../../database/database.service';

import type { RtgDrcSession } from './ratings-channels.service';
import { APP } from './ratings.constants';

interface DrcLikeRequest {
  headers: Record<string, string | string[] | undefined>;
  rtgDrcSession?: RtgDrcSession;
}

/*
 * Reads the same "Authorization: Bearer drc_..." session that the DRC module
 * issues (table drc_sessions, sha256 of the token), so ratings do not need
 * DirectChannelsModule to export its guard.
 */
@Injectable()
export class RtgDrcSessionGuard implements CanActivate {
  constructor(private readonly databaseService: DatabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<DrcLikeRequest>();
    const raw = request.headers.authorization;
    const header = Array.isArray(raw) ? raw[0] : raw;
    const token = /^Bearer (drc_[A-Za-z0-9_-]{20,80})$/.exec(header ?? '')?.[1];

    if (!token) {
      throw new UnauthorizedException({
        code: 'DRC_UNAUTHENTICATED',
        message: 'Send the session token as "Authorization: Bearer drc_...".',
      });
    }

    const row = await this.databaseService
      .getConnection()('drc_sessions')
      .withSchema(APP)
      .where({ access_hash: createHash('sha256').update(token).digest('hex') })
      .select<
        {
          id: string;
          customer_id: string | null;
          access_expires_at: Date;
          revoked_at: Date | null;
        }[]
      >('id', 'customer_id', 'access_expires_at', 'revoked_at')
      .first();

    if (
      !row ||
      row.revoked_at !== null ||
      row.access_expires_at.getTime() < Date.now()
    ) {
      throw new UnauthorizedException({
        code: 'DRC_SESSION_EXPIRED',
        message: 'The session has expired. Refresh it or sign in again.',
      });
    }

    request.rtgDrcSession = { id: row.id, customer_id: row.customer_id };

    return true;
  }
}

export const RtgDrcSessionParam = createParamDecorator(
  (_data: unknown, context: ExecutionContext): RtgDrcSession => {
    const request = context.switchToHttp().getRequest<DrcLikeRequest>();

    return request.rtgDrcSession as RtgDrcSession;
  },
);
