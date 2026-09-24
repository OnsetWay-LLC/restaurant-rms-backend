import { Controller, Get } from '@nestjs/common';
import {
  SecurityApiClient,
  SecurityHealthResponse,
} from './integrations/security/security-api.client';

@Controller()
export class AppController {
  constructor(private readonly securityApiClient: SecurityApiClient) {}

  @Get('security-health')
  securityHealth(): Promise<SecurityHealthResponse> {
    return this.securityApiClient.healthCheck();
  }
}
