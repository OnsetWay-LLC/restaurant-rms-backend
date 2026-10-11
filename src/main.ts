import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

import {
  PUBLIC_UPLOADS_PREFIX,
  publicUploadsRoot,
} from './common/uploads/public-uploads';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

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

  app.setGlobalPrefix('api/v1');

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.enableCors({
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
  });

  await app.listen(process.env.PORT ?? 3000, '0.0.0.0');
}

void bootstrap();
