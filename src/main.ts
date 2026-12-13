import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import type { ValidationError } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';

import {
  PUBLIC_UPLOADS_PREFIX,
  publicUploadsRoot,
} from './common/uploads/public-uploads';

/*
 * A4: a forgotten promise or a stray error in a background job must not
 * stop the whole server (the gateway then answers 502 for every request).
 * Log it with the stack so it can be found and fixed, and keep serving.
 */
process.on('unhandledRejection', (reason: unknown) => {
  console.error(
    '[fatal-guard] unhandledRejection:',
    reason instanceof Error ? (reason.stack ?? reason.message) : reason,
  );
});
process.on('uncaughtException', (error: Error) => {
  console.error('[fatal-guard] uncaughtException:', error.stack ?? error);
});

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });

  /*
   * Behind nginx / a load balancer set TRUST_PROXY (e.g. "1") so
   * req.ip is the real client IP (attendance branch-network check).
   */
  const trustProxy = process.env.TRUST_PROXY;

  if (trustProxy) {
    app.set(
      'trust proxy',
      /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy,
    );
  }

  /*
   * Security headers (X-Content-Type-Options, HSTS, frame protection...).
   * CSP is off because this is a JSON API (a few print pages return HTML).
   * Cross-origin resource policy stays "cross-origin" so the separate
   * frontend can show /uploads images.
   */
  app.disable('x-powered-by');
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  /*
   * Public files (menu images): /uploads/<path>, no token.
   */
  app.useStaticAssets(publicUploadsRoot(), {
    prefix: PUBLIC_UPLOADS_PREFIX,
    index: false,
    dotfiles: 'deny',
  });

  /*
   * PUT /menu/branding/draft can carry hundreds of builder keys: JSON
   * bodies up to 1 MB (the Express default is 100 KB).
   */
  app.useBodyParser('json', { limit: '1mb' });

  app.setGlobalPrefix('api/v1');

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      /* keeps `message` (array of strings) and adds the field + reason */
      exceptionFactory: (errors: ValidationError[]) => {
        const flat: { field: string; reasons: string[] }[] = [];
        const walk = (list: ValidationError[], parent: string) => {
          for (const e of list) {
            const field = parent ? `${parent}.${e.property}` : e.property;
            if (e.constraints) {
              flat.push({ field, reasons: Object.values(e.constraints) });
            }
            if (e.children?.length) walk(e.children, field);
          }
        };
        walk(errors, '');
        return new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: flat.flatMap((f) => f.reasons),
          errors: flat,
          error: 'Bad Request',
          statusCode: 400,
        });
      },
    }),
  );

  /*
   * CORS: set CORS_ORIGINS="https://app.example.com,http://192.168.1.126:8080"
   * in .env to allow only these frontends. Not set = any origin (dev only).
   */
  const corsOrigins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  if (corsOrigins.length === 0 && process.env.NODE_ENV === 'production') {
    console.warn(
      '[security] CORS_ORIGINS is not set: any website can call this API.',
    );
  }

  app.enableCors({
    origin: corsOrigins.length > 0 ? corsOrigins : true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Idempotency-Key',
      'X-Device-Token',
    ],
  });

  await app.listen(process.env.PORT ?? 3000, '0.0.0.0');
}

void bootstrap();
