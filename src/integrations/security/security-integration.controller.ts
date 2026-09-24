import { Controller, Get } from '@nestjs/common';

import { SecurityApiClient } from './security-api.client';

@Controller('integrations/security')
export class SecurityIntegrationController {
  constructor(private readonly securityApiClient: SecurityApiClient) {}

  @Get('health')
  health() {
    return this.securityApiClient.healthCheck();
  }
}
