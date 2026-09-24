import {
  HttpException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

export interface SecurityHealthResponse {
  [key: string]: unknown;
}

@Injectable()
export class SecurityApiClient {
  constructor(private readonly configService: ConfigService) {}

  private getBaseUrl(): string {
    const baseUrl = this.configService.get<string>('SECURITY_SERVICE_BASE_URL');

    if (!baseUrl) {
      throw new Error('SECURITY_SERVICE_BASE_URL is not configured');
    }

    return baseUrl.replace(/\/+$/, '');
  }

  private getServiceToken(): string {
    const token = this.configService.get<string>('SECURITY_SERVICE_TOKEN');

    if (!token) {
      throw new Error('SECURITY_SERVICE_TOKEN is not configured');
    }

    return token;
  }

  async healthCheck(): Promise<SecurityHealthResponse> {
    let response: Response;

    try {
      response = await fetch(`${this.getBaseUrl()}/healthz`, {
        method: 'GET',

        headers: {
          Authorization: `Bearer ${this.getServiceToken()}`,

          Accept: 'application/json',
        },

        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new ServiceUnavailableException({
        code: 'SECURITY_SERVICE_UNAVAILABLE',

        message: 'Security service is unavailable.',
      });
    }

    const responseText = await response.text();

    let data: unknown = null;

    if (responseText) {
      try {
        data = JSON.parse(responseText) as unknown;
      } catch {
        data = responseText;
      }
    }

    if (!response.ok) {
      throw new HttpException(
        {
          code: 'SECURITY_SERVICE_REQUEST_FAILED',

          message: 'Security service health check failed.',

          details: data,
        },
        response.status,
      );
    }

    if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
      return data as SecurityHealthResponse;
    }

    return {
      status: data,
    };
  }
}
