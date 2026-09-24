import { Module } from '@nestjs/common';

import { ConfigModule } from '@nestjs/config';

import { SecurityApiClient } from './security-api.client';
import { SecurityIntegrationController } from './security-integration.controller';

@Module({
  imports: [ConfigModule],

  controllers: [SecurityIntegrationController],

  providers: [SecurityApiClient],

  exports: [SecurityApiClient],
})
export class SecurityIntegrationModule {}
