import { createHash } from 'node:crypto';

import {
  CallHandler,
  ConflictException,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import { from, Observable } from 'rxjs';
import { mergeMap, tap } from 'rxjs/operators';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { DatabaseService } from '../../database/database.service';

const APP = 'app';
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_KEY = 100;
const RETENTION_DAYS = 7;

type IdemRequest = Request & { auth?: AuthenticatedUserContext };

interface Fingerprint {
  userKey: string;
  idemKey: string;
  route: string;
  hash: string;
}

/* the same JSON with the same bytes whatever the order of the keys */
function stable(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stable(entry)).join(',')}]`;
  }

  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;

    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
      .join(',')}}`;
  }

  return JSON.stringify(value) ?? 'null';
}

/*
 * One shared rule for every endpoint that reads an Idempotency-Key:
 * the same key on the same route with a DIFFERENT request (body, query or
 * path parameters) is a client mistake and answers 409
 * IDEMPOTENCY_KEY_REUSED. The same key with the same request still reaches the
 * endpoint, which replays its own original result as before.
 *
 * The fingerprint is stored only after a successful answer, so a request that
 * failed validation can be corrected and sent again with the same key.
 */
@Injectable()
export class IdempotencyFingerprintInterceptor implements NestInterceptor {
  private readonly logger = new Logger(IdempotencyFingerprintInterceptor.name);

  constructor(private readonly databaseService: DatabaseService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest<IdemRequest>();
    const print = this.fingerprintOf(req);

    if (!print) {
      return next.handle();
    }

    return from(this.assertNotReused(print)).pipe(
      mergeMap(() =>
        next.handle().pipe(
          tap({
            next: () => {
              void this.remember(print);
            },
          }),
        ),
      ),
    );
  }

  private fingerprintOf(req: IdemRequest): Fingerprint | null {
    if (!MUTATING.has(req.method.toUpperCase())) {
      return null;
    }

    const header = req.headers['idempotency-key'];
    const key = Array.isArray(header) ? header[0] : header;

    if (typeof key !== 'string' || key.trim() === '' || key.length > MAX_KEY) {
      return null;
    }

    const route = (req as unknown as { route?: { path?: unknown } }).route
      ?.path;
    const routePath = typeof route === 'string' ? route : req.path;
    const hash = createHash('sha256')
      .update(
        stable({
          method: req.method.toUpperCase(),
          params: req.params as unknown,
          query: req.query as unknown,
          body: req.body as unknown,
        }),
      )
      .digest('hex');

    return {
      userKey: req.auth?.claims.sub ?? '',
      idemKey: key.trim(),
      route: `${req.method.toUpperCase()} ${routePath}`.slice(0, 200),
      hash,
    };
  }

  private async assertNotReused(print: Fingerprint): Promise<void> {
    let stored: { fingerprint: string } | undefined;

    try {
      stored = await this.databaseService
        .getConnection()('sys_idempotency_keys')
        .withSchema(APP)
        .where({
          user_key: print.userKey,
          idem_key: print.idemKey,
          route: print.route,
        })
        .select<{ fingerprint: string }[]>('fingerprint')
        .first();
    } catch (error) {
      /* the check must never block a request */
      this.logger.warn(
        `Idempotency lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );

      return;
    }

    if (stored && stored.fingerprint !== print.hash) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_REUSED',
        message:
          'This Idempotency-Key was already used for a different request. Send a new key for a new request.',
      });
    }
  }

  private async remember(print: Fingerprint): Promise<void> {
    try {
      const db = this.databaseService.getConnection();

      await db('sys_idempotency_keys')
        .withSchema(APP)
        .insert({
          user_key: print.userKey,
          idem_key: print.idemKey,
          route: print.route,
          fingerprint: print.hash,
        })
        .onConflict(['user_key', 'idem_key', 'route'])
        .ignore();

      if (Math.random() < 0.01) {
        await db('sys_idempotency_keys')
          .withSchema(APP)
          .where(
            'created_at',
            '<',
            db.raw(`now() - interval '${String(RETENTION_DAYS)} days'`),
          )
          .delete();
      }
    } catch (error) {
      this.logger.warn(
        `Idempotency fingerprint not saved: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
