import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import type { ValidationError } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

import {
  PUBLIC_UPLOADS_PREFIX,
  publicUploadsRoot,
} from './common/uploads/public-uploads';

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

  app.enableCors({
    origin: true,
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
